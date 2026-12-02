use crate::{
    types::{CpuStaticInfo, DiskSpace, SystemInfo, SystemUsage},
    vendor::{nvidia, vulkan},
    SYSTEM_INFO,
};
use sysinfo::System;

fn compute_system_info() -> SystemInfo {
    let mut system = System::new();
    system.refresh_memory();

    let mut gpu_map = std::collections::HashMap::new();
    for gpu in nvidia::get_nvidia_gpus() {
        gpu_map.insert(gpu.uuid.clone(), gpu);
    }

    let vulkan_gpus = vulkan::get_vulkan_gpus();

    for gpu in vulkan_gpus {
        match gpu_map.get_mut(&gpu.uuid) {
            // for existing NVIDIA GPUs, add Vulkan info
            Some(nvidia_gpu) => {
                nvidia_gpu.vulkan_info = gpu.vulkan_info;
            }
            None => {
                gpu_map.insert(gpu.uuid.clone(), gpu);
            }
        }
    }

    let os_type = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    };
    let os_name = System::long_os_version().unwrap_or("Unknown".to_string());

    SystemInfo {
        cpu: CpuStaticInfo::new(),
        os_type: os_type.to_string(),
        os_name,
        total_memory: system.total_memory() / 1024 / 1024, // bytes to MiB
        gpus: gpu_map.into_values().collect(),
    }
}

#[tauri::command]
pub fn get_system_info() -> SystemInfo {
    // Fast path: use cache if present
    {
        let guard = SYSTEM_INFO.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref info) = *guard {
            return info.clone();
        }
    }
    // Cache miss or invalidated: compute and store
    let info = compute_system_info();
    {
        let mut guard = SYSTEM_INFO.write().unwrap_or_else(|e| e.into_inner());
        *guard = Some(info.clone());
    }
    info
}

/// Invalidates cached hardware info so the next get_system_info() re-detects GPUs.
/// Call this after system resume on Linux to fix "No GPU detected" (driver state is
/// reset after sleep and the previous cache may be stale or empty).
#[tauri::command]
pub fn refresh_system_info() {
    #[cfg(target_os = "linux")]
    nvidia::invalidate_nvml();
    let mut guard = SYSTEM_INFO.write().unwrap_or_else(|e| e.into_inner());
    *guard = None;
}

#[tauri::command]
pub fn get_system_usage() -> SystemUsage {
    let mut system = System::new();
    system.refresh_memory();

    // need to refresh 2 times to get CPU usage
    system.refresh_cpu_all();
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
    system.refresh_cpu_all();

    let cpus = system.cpus();
    let cpu_usage =
        cpus.iter().map(|cpu| cpu.cpu_usage()).sum::<f32>() / (cpus.len().max(1) as f32);

    SystemUsage {
        cpu: cpu_usage,
        used_memory: system.used_memory() / 1024 / 1024, // bytes to MiB,
        total_memory: system.total_memory() / 1024 / 1024, // bytes to MiB,
        available_memory: system.available_memory() / 1024 / 1024, // bytes to MiB
        gpus: get_system_info()
            .gpus
            .iter()
            .map(|gpu| gpu.get_usage())
            .collect(),
    }
}

/// Free and total space of the volume holding `path` (the models folder, so a
/// download can be checked against the disk it will land on).
#[tauri::command]
pub fn get_disk_space(path: String) -> Result<DiskSpace, String> {
    disk_space_for(std::path::Path::new(&path))
}

pub(crate) fn disk_space_for(path: &std::path::Path) -> Result<DiskSpace, String> {
    // The folder may not exist yet on a fresh install; measure the nearest
    // existing ancestor, which is on the same volume.
    let mut probe = path.to_path_buf();
    while !probe.exists() {
        if !probe.pop() {
            break;
        }
    }
    let target = std::fs::canonicalize(&probe).unwrap_or(probe);
    let disks = sysinfo::Disks::new_with_refreshed_list();
    disks
        .list()
        .iter()
        .filter(|d| target.starts_with(d.mount_point()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| DiskSpace {
            mount_point: d.mount_point().to_string_lossy().into_owned(),
            available: d.available_space(),
            total: d.total_space(),
        })
        .ok_or_else(|| format!("no volume found for {}", target.display()))
}

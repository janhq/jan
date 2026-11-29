/// The fixed context MLX models are seeded with. MLX has no auto-fit, so the
/// empty llamacpp default below would leave the window to the mlx server.
export const MLX_DEFAULT_CTX_LEN = 8192

/// Per-model KV cache type choices: inherit, then the types the engine-wide
/// dropdowns offer (extensions/llamacpp-extension/settings.json).
const kvCacheTypeOptions = [
  { value: '', name: 'Inherit global' },
  { value: 'f32', name: 'f32' },
  { value: 'f16', name: 'f16' },
  { value: 'bf16', name: 'bf16' },
  { value: 'f8_e4m3', name: 'f8_e4m3' },
  { value: 'q8_0', name: 'q8_0' },
  { value: 'q4_0', name: 'q4_0' },
  { value: 'q4_1', name: 'q4_1' },
  { value: 'iq4_nl', name: 'iq4_nl' },
  { value: 'q5_0', name: 'q5_0' },
  { value: 'q5_1', name: 'q5_1' },
]

export const modelSettings = {
  ctx_len: {
    key: 'ctx_len',
    title: 'Context Size',
    description:
      'Size of the prompt context. Leave empty to auto-fit when --fit is on.',
    controller_type: 'input',
    controller_props: {
      // Empty, not 8192: an explicit value pins n_ctx and upstream's fit then
      // leaves the context alone. With fit off, preset.ts's [*] ctx-size =
      // 8192 still applies, so the effective default is unchanged there.
      // MLX overrides this with MLX_DEFAULT_CTX_LEN.
      value: '',
      placeholder: 'auto',
      type: 'number',
    },
  },
  ngl: {
    key: 'ngl',
    title: 'GPU Layers',
    description:
      'Model layers to keep in VRAM. Leave empty for automatic (VRAM-aware) offload; -1 is auto, -2 offloads all layers, 0 is CPU only.',
    controller_type: 'input',
    controller_props: {
      // Empty, not 100: a value here pins offload and defeats llama.cpp's own
      // VRAM-aware auto, which is an OOM on a small GPU.
      value: '',
      placeholder: 'auto',
      type: 'number',
    },
  },
  temperature: {
    key: 'temperature',
    title: 'Temperature',
    description:
      'Temperature for sampling (higher = more random). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '0.6',
      type: 'number',
      min: 0,
      step: 0.01,
    },
  },
  top_k: {
    key: 'top_k',
    title: 'Top K',
    description:
      'Top-K sampling (0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '40',
      type: 'number',
    },
  },
  top_p: {
    key: 'top_p',
    title: 'Top P',
    description:
      'Top-P sampling (1.0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '0.9',
      type: 'number',
    },
  },
  min_p: {
    key: 'min_p',
    title: 'Min P',
    description:
      'Min-P sampling (0.0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '0.1',
      type: 'number',
    },
  },
  repeat_last_n: {
    key: 'repeat_last_n',
    title: 'Repeat Last N',
    description:
      'Number of tokens to consider for repeat penalty (0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '64',
      type: 'number',
      min: 0,
    },
  },
  repeat_penalty: {
    key: 'repeat_penalty',
    title: 'Repeat Penalty',
    description:
      'Penalize repeating token sequences (1.0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '1.0',
      type: 'number',
    },
  },
  presence_penalty: {
    key: 'presence_penalty',
    title: 'Presence Penalty',
    description:
      'Repeat alpha presence penalty (0.0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '0.0',
      type: 'number',
    },
  },
  frequency_penalty: {
    key: 'frequency_penalty',
    title: 'Frequency Penalty',
    description:
      'Repeat alpha frequency penalty (0.0 = disabled). This is the default setting on load and can be overridden by the assistant settings.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '0.0',
      type: 'number',
    },
  },
  chatTemplate: {
    key: 'chat_template',
    title: 'Custom Jinja Chat template',
    description:
      'Custom Jinja chat_template for the model: a built-in template name, an inline template body, or an absolute path to a .jinja file',
    controller_type: 'textarea',
    controller_props: {
      value: '',
      placeholder:
        'e.g., {% for message in messages %}...{% endfor %} or /path/to/template.jinja (default is read from GGUF)',
      type: 'text',
      textAlign: 'right',
    },
  },
  grammar: {
    key: 'grammar',
    title: 'Grammar',
    description:
      'GBNF grammar to constrain generations: an inline grammar body or an absolute path to a .gbnf file',
    controller_type: 'textarea',
    controller_props: {
      value: '',
      placeholder: 'e.g., root ::= "yes" | "no" or /path/to/grammar.gbnf',
      type: 'text',
      textAlign: 'right',
    },
  },
  cpu_moe: {
    key: 'cpu_moe',
    title: 'Keep all Experts in CPU',
    description:
      'Keep all Mixture of Experts (MoE) weights in the CPU (if GPU is used).',
    controller_type: 'checkbox',
    controller_props: {
      value: false,
    },
  },
  n_cpu_moe: {
    key: 'n_cpu_moe',
    title: 'Number of MoE weights in the CPU',
    description:
      'Keep the Mixture of Experts (MoE) weights of the first N layers in the CPU (if GPU is used)',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '24',
      type: 'number',
    },
  },
  n_cpu_ffn: {
    key: 'n_cpu_ffn',
    title: 'Number of dense FFN weights in the CPU',
    description:
      'Keep the dense feed-forward weights of the first N layers in the CPU (if GPU is used). For dense models; MoE experts use the setting above.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '24',
      type: 'number',
    },
  },
  moe_cache_mib: {
    key: 'moe_cache_mib',
    title: 'MoE expert GPU cache (MiB)',
    description:
      'Experimental. GPU memory for caching the MoE experts kept in the CPU by the settings above, which speeds those models up. Applies to MoE models only and is ignored for any other model. Needs a single GPU. Leave empty to disable.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '4096',
      type: 'number',
    },
  },
  moe_cache_cpu_share: {
    key: 'moe_cache_cpu_share',
    title: 'MoE cache misses computed on the CPU',
    description:
      'Experimental. Once the MoE expert GPU cache above is full, the share of cache misses (0 to 1) the CPU computes from its own copy of the experts instead of uploading them to the GPU. Has no effect unless the cache is enabled. Leave empty for 0.',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: '0.25',
      type: 'number',
      min: 0,
      max: 1,
      step: 0.05,
    },
  },
  override_tensor_buffer_t: {
    key: 'override_tensor_buffer_t',
    title: 'Override Tensor Buffer Type',
    description: 'Override the tensor buffer type for the model',
    controller_type: 'input',
    controller_props: {
      value: '',
      placeholder: 'e.g., layers\\.\\d+\\.ffn_.*=CPU',
      type: 'text',
    },
  },
  no_kv_offload: {
    key: 'no_kv_offload',
    title: 'Disable KV Offload',
    description: 'Disable KV cache offload to GPU (if GPU is used).',
    controller_type: 'checkbox',
    controller_props: {
      value: false,
    },
  },
  batch_size: {
    key: 'batch_size',
    title: 'Batch Size',
    description: 'Logical maximum batch size for processing prompts.',
    controller_type: 'input',
    controller_props: {
      value: 2048,
      placeholder: '2048',
      type: 'number',
      textAlign: 'right',
    },
  },
  load_mode: {
    key: 'load_mode',
    title: 'Load Mode',
    description:
      'How this model\'s weights are read into memory. Inherit global uses the engine-wide Load Mode; any other choice, including Auto, overrides it for this model.',
    controller_type: 'dropdown',
    controller_props: {
      // Empty means inherit: the extension drops the yaml key, so no
      // load-mode line is written for the model. Auto is not that: it is an
      // explicit override of a non-auto global.
      value: '',
      options: [
        { value: '', name: 'Inherit global' },
        { value: 'auto', name: 'Auto (mmap if supported)' },
        { value: 'none', name: 'None (no mmap)' },
        { value: 'mmap', name: 'mmap' },
        { value: 'mlock', name: 'mlock (no mmap)' },
        { value: 'mmap+mlock', name: 'mmap + mlock' },
        { value: 'dio', name: 'Direct I/O' },
      ],
    },
  },
  cache_type_k: {
    key: 'cache_type_k',
    title: 'KV Cache K Type',
    description:
      'KV cache data type for Keys for this model. Inherit global uses the engine-wide KV Cache K Type; any other choice, including f16, overrides it for this model. Some models lose more quality than others when quantized.',
    controller_type: 'dropdown',
    controller_props: {
      // Empty means inherit: the extension drops the yaml key, so no
      // cache-type-k line is written for the model. f16 is not that: it is
      // an explicit override of a quantized global.
      value: '',
      options: kvCacheTypeOptions,
    },
  },
  cache_type_v: {
    key: 'cache_type_v',
    title: 'KV Cache V Type',
    description:
      'KV cache data type for Values for this model. Inherit global uses the engine-wide KV Cache V Type; any other choice, including f16, overrides it for this model. A quantized V cache needs Flash Attention, so the model will not load with Flash Attention set to Off.',
    controller_type: 'dropdown',
    controller_props: {
      value: '',
      options: kvCacheTypeOptions,
    },
  },
  reasoning: {
    key: 'reasoning',
    title: 'Reasoning',
    description:
      "Use reasoning/thinking in the chat. 'auto' detects from the chat template.",
    controller_type: 'dropdown',
    controller_props: {
      value: 'auto',
      options: [
        { value: 'auto', name: 'Auto' },
        { value: 'on', name: 'On' },
        { value: 'off', name: 'Off' },
      ],
    },
  },
}

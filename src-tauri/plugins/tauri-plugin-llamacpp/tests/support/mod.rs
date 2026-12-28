//! A model small enough to generate in the test itself.
//!
//! Real inference needs a real GGUF, and downloading one is what kept the
//! engine suites from ever running in CI. This writes a two-layer llama with
//! random weights: it answers with noise, but it loads, tokenizes, fills a KV
//! cache and streams exactly like a model that does not.

use std::io::Write;
use std::path::Path;

/// Long enough that a reply can be kept running while a test does something
/// else to the engine.
pub const CONTEXT: u32 = 65536;

const EMBD: u64 = 64;
const FF: u64 = 128;
const HEADS: u32 = 4;
const LAYERS: u32 = 2;
const ALIGNMENT: usize = 32;

const U32: u32 = 4;
const I32: u32 = 5;
const F32: u32 = 6;
const STRING: u32 = 8;
const ARRAY: u32 = 9;

#[derive(Default)]
struct Metadata {
    count: u64,
    bytes: Vec<u8>,
}

impl Metadata {
    fn key(&mut self, key: &str, kind: u32) -> &mut Vec<u8> {
        self.count += 1;
        put_str(&mut self.bytes, key);
        self.bytes.extend(kind.to_le_bytes());
        &mut self.bytes
    }

    fn u32(&mut self, key: &str, v: u32) {
        self.key(key, U32).extend(v.to_le_bytes());
    }

    fn f32(&mut self, key: &str, v: f32) {
        self.key(key, F32).extend(v.to_le_bytes());
    }

    fn string(&mut self, key: &str, v: &str) {
        put_str(self.key(key, STRING), v);
    }

    fn array(&mut self, key: &str, item: u32, len: usize) -> &mut Vec<u8> {
        let out = self.key(key, ARRAY);
        out.extend(item.to_le_bytes());
        out.extend((len as u64).to_le_bytes());
        out
    }
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    out.extend((s.len() as u64).to_le_bytes());
    out.extend(s.as_bytes());
}

/// Byte tokens plus printable ASCII, so any prompt tokenizes without a merge
/// table.
fn vocabulary() -> Vec<(String, i32)> {
    const NORMAL: i32 = 1;
    const UNKNOWN: i32 = 2;
    const CONTROL: i32 = 3;
    const BYTE: i32 = 6;
    let mut v = vec![
        ("<unk>".to_string(), UNKNOWN),
        ("<s>".to_string(), CONTROL),
        ("</s>".to_string(), CONTROL),
    ];
    v.extend((0..=255u8).map(|b| (format!("<0x{b:02X}>"), BYTE)));
    v.push(("\u{2581}".to_string(), NORMAL));
    v.extend((33..127u8).map(|c| ((c as char).to_string(), NORMAL)));
    v
}

/// Small deterministic weights, so a failure reproduces.
fn weights(seed: &mut u64, n: u64) -> Vec<f32> {
    (0..n)
        .map(|_| {
            *seed ^= *seed << 13;
            *seed ^= *seed >> 7;
            *seed ^= *seed << 17;
            ((*seed >> 40) as f32 / (1u64 << 24) as f32 - 0.5) * 0.2
        })
        .collect()
}

/// Writes the model to `path`.
pub fn write_tiny_gguf(path: &Path) {
    let vocab = vocabulary();
    let n_vocab = vocab.len() as u64;

    let mut meta = Metadata::default();
    meta.string("general.architecture", "llama");
    meta.string("general.name", "tiny");
    meta.u32("llama.context_length", CONTEXT);
    meta.u32("llama.embedding_length", EMBD as u32);
    meta.u32("llama.block_count", LAYERS);
    meta.u32("llama.feed_forward_length", FF as u32);
    meta.u32("llama.attention.head_count", HEADS);
    meta.u32("llama.attention.head_count_kv", HEADS);
    meta.f32("llama.attention.layer_norm_rms_epsilon", 1e-5);
    meta.u32("llama.rope.dimension_count", EMBD as u32 / HEADS);
    meta.u32("llama.vocab_size", n_vocab as u32);
    meta.string("tokenizer.ggml.model", "llama");
    let out = meta.array("tokenizer.ggml.tokens", STRING, vocab.len());
    vocab.iter().for_each(|(t, _)| put_str(out, t));
    let out = meta.array("tokenizer.ggml.scores", F32, vocab.len());
    vocab.iter().for_each(|_| out.extend(0f32.to_le_bytes()));
    let out = meta.array("tokenizer.ggml.token_type", I32, vocab.len());
    vocab.iter().for_each(|(_, k)| out.extend(k.to_le_bytes()));
    meta.u32("tokenizer.ggml.unknown_token_id", 0);
    meta.u32("tokenizer.ggml.bos_token_id", 1);
    meta.u32("tokenizer.ggml.eos_token_id", 2);
    meta.string(
        "tokenizer.chat_template",
        "{% for m in messages %}{{ m.role }}: {{ m.content }}\n{% endfor %}assistant:",
    );

    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    let mut tensors: Vec<(String, Vec<u64>, Vec<f32>)> = Vec::new();
    let mut random = |name: String, dims: Vec<u64>| {
        let data = weights(&mut seed, dims.iter().product());
        tensors.push((name, dims, data));
    };
    random("token_embd.weight".into(), vec![EMBD, n_vocab]);
    random("output.weight".into(), vec![EMBD, n_vocab]);
    for i in 0..LAYERS {
        for t in ["attn_q", "attn_k", "attn_v", "attn_output"] {
            random(format!("blk.{i}.{t}.weight"), vec![EMBD, EMBD]);
        }
        random(format!("blk.{i}.ffn_gate.weight"), vec![EMBD, FF]);
        random(format!("blk.{i}.ffn_up.weight"), vec![EMBD, FF]);
        random(format!("blk.{i}.ffn_down.weight"), vec![FF, EMBD]);
    }
    let ones = |name: String| (name, vec![EMBD], vec![1f32; EMBD as usize]);
    tensors.push(ones("output_norm.weight".into()));
    for i in 0..LAYERS {
        tensors.push(ones(format!("blk.{i}.attn_norm.weight")));
        tensors.push(ones(format!("blk.{i}.ffn_norm.weight")));
    }

    let mut head = Vec::new();
    head.extend(b"GGUF");
    head.extend(3u32.to_le_bytes());
    head.extend((tensors.len() as u64).to_le_bytes());
    head.extend(meta.count.to_le_bytes());
    head.extend(&meta.bytes);
    let mut data = Vec::new();
    for (name, dims, values) in &tensors {
        put_str(&mut head, name);
        head.extend((dims.len() as u32).to_le_bytes());
        dims.iter().for_each(|d| head.extend(d.to_le_bytes()));
        head.extend(0u32.to_le_bytes()); // GGML_TYPE_F32
        head.extend((data.len() as u64).to_le_bytes());
        values.iter().for_each(|v| data.extend(v.to_le_bytes()));
        data.resize(data.len().next_multiple_of(ALIGNMENT), 0);
    }
    head.resize(head.len().next_multiple_of(ALIGNMENT), 0);

    let mut f = std::fs::File::create(path).expect("the model file should be creatable");
    f.write_all(&head).unwrap();
    f.write_all(&data).unwrap();
}

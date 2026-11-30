"""Prepare plugin-owned weights and run the selected offline speech model."""
import io
import json
import os
import shutil
import sys
import wave
from fnmatch import fnmatch
from pathlib import Path


def prepare(repo, model_dir, backend, reuse_cache=True):
    from huggingface_hub import snapshot_download
    patterns = ["*.json", "*.safetensors", "*.bin", "*.txt", "*.model", "*.tiktoken"]
    if backend == "kokoro":
        patterns = ["config.json", "*.safetensors", "voices/z*.pt", "voices/z*.safetensors"]
    if backend == "piper":
        patterns = ["zh/zh_CN/huayan/medium/zh_CN-huayan-medium.onnx*"]
    # Read a fully cached model without network access or taking ownership of shared files.
    try:
        if not reuse_cache:
            raise FileNotFoundError
        cached = Path(snapshot_download(repo, local_files_only=True))
        weights = [p for p in cached.rglob("*") if p.is_file() and
                   any(fnmatch(p.relative_to(cached).as_posix(), rule) for rule in patterns)]
        if not any(p.suffix in (".safetensors", ".bin", ".onnx") for p in weights):
            raise FileNotFoundError("没有已缓存的模型权重")
        for source in weights:
            dest = model_dir / source.relative_to(cached)
            dest.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.link(source.resolve(), dest)
            except OSError:
                shutil.copyfile(source, dest)
        return True
    except (FileNotFoundError, OSError):
        pass
    except Exception as error:
        from huggingface_hub.errors import LocalEntryNotFoundError
        if not isinstance(error, LocalEntryNotFoundError):
            raise
    snapshot_download(repo, local_dir=str(model_dir), allow_patterns=patterns)
    return False


def load_engine(backend, path):
    if backend == "qwen-asr":
        from mlx_audio.stt.utils import load_model
        return load_model(str(path))
    if backend == "kokoro":
        from mlx_audio.tts.utils import load_model
        from misaki import zh
        return load_model(str(path))
    if backend == "whisper":
        import ctranslate2
        from faster_whisper import WhisperModel
        if ctranslate2.get_cuda_device_count():
            try:
                return WhisperModel(str(path), device="cuda", compute_type="auto", local_files_only=True)
            except RuntimeError:
                pass
        return WhisperModel(str(path), device="cpu", compute_type="int8", local_files_only=True)
    if backend == "piper":
        from piper import PiperVoice
        return PiperVoice.load(str(next(path.rglob("*.onnx"))))
    if backend == "mlx-lm":
        from mlx_lm import load
        return load(str(path))
    if backend == "transformers":
        from transformers import AutoModelForCausalLM, AutoTokenizer
        return AutoModelForCausalLM.from_pretrained(str(path), device_map="auto"), AutoTokenizer.from_pretrained(str(path))
    raise ValueError("不支持的本机模型")


def infer(model, backend, job):
    if backend == "qwen-asr":
        result = model.generate(job["input"], hotwords=job.get("hints") or None, verbose=False)
        return result.text.strip()
    if backend == "whisper":
        segments, _ = model.transcribe(job["input"], language=job.get("language") or None,
                                       initial_prompt="，".join(job.get("hints", [])) or None)
        return "".join(s.text for s in segments).strip()
    if backend == "kokoro":
        import numpy as np
        with wave.open(job["output"], "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            for part in model.generate(text=job["text"], voice=job.get("voice") or "zm_yunjian",
                                       lang_code="z", speed=job.get("speed") or 1.0):
                if not output.getnframes():
                    output.setframerate(int(part.sample_rate))
                data = np.asarray(part.audio, dtype=np.float32).reshape(-1)
                output.writeframes((np.clip(data, -1, 1) * 32767).astype("<i2").tobytes())
        return ""
    if backend == "piper":
        with wave.open(job["output"], "wb") as output:
            model.synthesize_wav(job["text"], output)
        return ""
    llm, tokenizer = model
    messages = [{"role": "user", "content": job["text"]}]
    prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    if backend == "mlx-lm":
        from mlx_lm import generate
        return generate(llm, tokenizer, prompt=prompt, max_tokens=768, verbose=False).strip()
    batch = tokenizer(prompt, return_tensors="pt").to(llm.device)
    generated = llm.generate(**batch, max_new_tokens=768, do_sample=False)
    return tokenizer.decode(generated[0, batch.input_ids.shape[-1]:], skip_special_tokens=True).strip()


def main():
    action, backend, repo, path = sys.argv[1:5]
    path = Path(path)
    if action == "install":
        reused = prepare(repo, path, backend)
        try:
            load_engine(backend, path)
        except (FileNotFoundError, OSError, ValueError, RuntimeError):
            if not reused:
                raise
            print("已有缓存未通过加载检查，正在补全模型文件…", flush=True)
            shutil.rmtree(path)
            prepare(repo, path, backend, reuse_cache=False)
            load_engine(backend, path)
        if backend == "whisper":
            # Confirm that the audio decoder and the installed PyAV version agree on their API.
            from faster_whisper.audio import decode_audio
            sample = io.BytesIO()
            with wave.open(sample, "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                wav.writeframes(bytes(3200))
            sample.seek(0)
            decode_audio(sample, sampling_rate=16000)
        print("模型加载检查通过", flush=True)
        return
    job = json.loads(Path(sys.argv[5]).read_text(encoding="utf-8"))
    model = load_engine(backend, path)
    answer = infer(model, backend, job)
    Path(job["result"]).write_text(answer, encoding="utf-8")


if __name__ == "__main__":
    main()

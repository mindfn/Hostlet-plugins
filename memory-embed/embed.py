"""Local embedding worker for the memory-embed plugin.

Started by the host as a child process. Talks over stdin/stdout, one JSON object per line:
  host -> {"id": 1, "texts": ["..."]}        model -> {"id": 1, "vectors": [[...]]}
On start it prints {"ready": true, "dim": N}; with --download it only fetches the model and exits.
"""
import argparse
from contextlib import redirect_stdout
import json
import sys


def fastembed_encoder(name, cache):
    from fastembed import TextEmbedding

    model = TextEmbedding(model_name=name, cache_dir=cache)
    return lambda texts: [vector.tolist() for vector in model.embed(texts)]


def mlx_encoder(name):
    import mlx.core as mx
    from mlx_embeddings.utils import generate, load

    mx.set_default_device(mx.gpu)
    mx.set_cache_limit(0)
    model, tokenizer = load(name)

    def encode(texts):
        try:
            output = generate(model, tokenizer, texts, max_length=2048)
            if getattr(output, "text_embeds", None) is not None:
                output = output.text_embeds
            elif getattr(output, "last_hidden_state", None) is not None:
                output = output.last_hidden_state
            vectors = output.astype(mx.float32)
            if vectors.ndim == 3:
                vectors = mx.mean(vectors, axis=1)
            norms = mx.linalg.norm(vectors, axis=1, keepdims=True)
            return (vectors / mx.where(norms > 0, norms, 1.0)).tolist()
        finally:
            mx.clear_cache()

    return encode


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", choices=("fastembed", "mlx"), default="fastembed")
    parser.add_argument("--model", required=True)
    parser.add_argument("--cache", required=True)
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()

    with redirect_stdout(sys.stderr):
        encode = mlx_encoder(args.model) if args.backend == "mlx" else fastembed_encoder(args.model, args.cache)
        dim = len(encode(["hostlet"])[0])
    if args.download:
        print(json.dumps({"downloaded": True, "dim": dim}), flush=True)
        return
    print(json.dumps({"ready": True, "dim": dim}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = json.loads(line)
        try:
            with redirect_stdout(sys.stderr):
                vectors = encode(request["texts"])
            print(json.dumps({"id": request["id"], "vectors": vectors}), flush=True)
        except Exception as error:  # one bad request must not end the process
            print(json.dumps({"id": request["id"], "error": str(error)}), flush=True)


if __name__ == "__main__":
    main()

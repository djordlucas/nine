#!/usr/bin/env python3
"""MLX shim: serves Ollama-style /api/embeddings via local MLX (mlx-embeddings),
proxies everything else (chat completions, models, SSE streams) to mlx_lm.server.

Run (host, Apple silicon):
  uv run --with aiohttp --with mlx-embeddings --python 3.13 python tests/evals/mlx_embed_shim.py

Listen :8001. Point NINE_LLM_ENDPOINT at http://localhost:8001/v1 and set
NINE_EVAL_EMBED_MODEL=mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ so live evals
get chat completions from mlx_lm.server (:8000) AND embeddings from local MLX:
  - chat:  POST /v1/chat/completions  -> proxied to 127.0.0.1:8000
  - embed: POST /v1/api/embeddings    -> answered locally with MLX
"""
import asyncio
import json
import sys

from aiohttp import web, ClientSession

UPSTREAM = "http://127.0.0.1:8000"
LISTEN_PORT = 8001
EMBED_MODEL = "mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ"

_model = None
_proc = None


def load_model():
    global _model, _proc
    if _model is None:
        from mlx_embeddings import load
        print(f"loading embed model {EMBED_MODEL} ...", flush=True)
        _model, _proc = load(EMBED_MODEL)
        print("embed model loaded", flush=True)
    return _model, _proc


def embed_texts(texts):
    from mlx_embeddings import generate
    m, p = load_model()
    out = generate(m, p, texts)
    e = getattr(out, "text_embeds", None)
    if e is None:
        e = getattr(out, "pooler_output", None) or out.last_hidden_state
        # mean-pool last hidden state over tokens if no pooler
        import mlx.core as mx
        e = mx.mean(e, axis=1)
    return e.tolist()


async def handle_embed(request: web.Request) -> web.Response:
    body = await request.json()
    model = body.get("model", EMBED_MODEL)
    prompt = body.get("prompt", body.get("input", ""))
    texts = prompt if isinstance(prompt, list) else [prompt]
    try:
        vecs = await asyncio.to_thread(embed_texts, texts)
    except Exception as exc:  # noqa: BLE001
        print(f"embed error: {exc}", file=sys.stderr, flush=True)
        return web.json_response({"error": str(exc)}, status=500)
    if isinstance(prompt, list):
        return web.json_response({"embeddings": vecs})
    return web.json_response({"embedding": vecs[0]})


HOP = {"connection", "keep-alive", "transfer-encoding", "content-encoding",
       "content-length", "host", "upgrade"}


async def proxy(request: web.Request) -> web.StreamResponse:
    path = request.rel_url.path
    qs = f"?{request.rel_url.query_string}" if request.rel_url.query_string else ""
    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP}
    body = await request.read()
    async with ClientSession() as sess:
        async with sess.request(
            request.method, UPSTREAM + path + qs, headers=headers, data=body,
            timeout=None,
        ) as up:
            resp = web.StreamResponse(status=up.status)
            for k, v in up.headers.items():
                if k.lower() not in HOP:
                    resp.headers[k] = v
            await resp.prepare(request)
            async for chunk in up.content.iter_any():
                await resp.write(chunk)
            await resp.write_eof()
            return resp


async def handler(request: web.Request) -> web.StreamResponse:
    if request.method == "POST" and request.rel_url.path.endswith("/api/embeddings"):
        return await handle_embed(request)
    return await proxy(request)


app = web.Application()
app.router.add_route("*", "/{tail:.*}", handler)

if __name__ == "__main__":
    load_model()
    web.run_app(app, host="0.0.0.0", port=LISTEN_PORT, print=None)

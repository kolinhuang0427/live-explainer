#!/usr/bin/env python3
"""Run Kokoro's audio decoder on an Apple Silicon GPU, using the weights of the ONNX model file.

About 97% of Kokoro's work is the decoder, a convolution stack that a GPU runs many times faster
than a CPU. This module splits the ONNX graph into three parts:

  front.onnx   text encoder, timing, pitch and the harmonic source  (CPU, onnxruntime)
  decoder      the convolution stack                                (GPU, MLX)
  tail.onnx    inverse STFT                                         (CPU, onnxruntime)

Pronunciation, timing and intonation therefore come from the same code and weights as before, and
no other model file is needed. `build` writes the parts once, `check` compares them with the
original model, and `GpuSession` stands in for the onnxruntime session that kokoro-onnx calls.

  kokoro_gpu.py build --model kokoro-v1.0.onnx --out DIR
  kokoro_gpu.py check --model kokoro-v1.0.onnx --voices voices-v1.0.bin --bundle DIR [--threads N]
"""

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

# Bump when the layout of the bundle or the meaning of the graph changes.
BUNDLE_VERSION = 1

ENCODER_OUTPUTS = [
    "/encoder/MatMul_1_output_0",
    "/encoder/Reshape_output_0",
    "/encoder/Reshape_1_output_0",
]
HARMONICS = "/decoder/decoder/generator/Concat_3_output_0"
SPECTRUM = "/decoder/decoder/generator/conv_post/Conv_output_0"
MODEL_INPUTS = ["tokens", "style", "speed"]

SUPPORTED_OPS = {
    "Add", "Concat", "Conv", "ConvTranspose", "Div", "Gemm", "LeakyRelu", "Mul", "Pad", "Pow",
    "ReduceMean", "Resize", "Sin", "Slice", "Sqrt", "Sub", "Unsqueeze",
}  # fmt: skip

CHECK_SENTENCES = [
    "Live Explainer is ready to narrate your first film with the Kokoro voice.",
    "Each scene passes five checks in order, and only then does it reach the person watching.",
]


class GpuError(RuntimeError):
    """The GPU decoder failed; the same text may still work on the CPU."""


def build(model_path, out_dir):
    """Write front.onnx, tail.onnx, decoder.json and decoder.safetensors into out_dir."""
    import mlx.core as mx
    import numpy as np
    import onnx
    import onnx.utils
    from onnx import helper, numpy_helper

    model = onnx.load(model_path)
    graph = model.graph
    os.makedirs(out_dir, exist_ok=True)
    extractor = onnx.utils.Extractor(model)
    front = extractor.extract_model(MODEL_INPUTS, ENCODER_OUTPUTS + [HARMONICS])
    onnx.save(front, os.path.join(out_dir, "front.onnx"))
    tail = extractor.extract_model([SPECTRUM], [graph.output[0].name])
    onnx.save(tail, os.path.join(out_dir, "tail.onnx"))

    weights = {init.name: init for init in graph.initializer}
    producer = {name: node for node in graph.node for name in node.output}
    boundary = set(ENCODER_OUTPUTS + [HARMONICS, "style"])

    # Depth-first walk from the decoder's output back to its inputs, in execution order.
    nodes, constants, done = [], {}, set()
    stack = [(SPECTRUM, False)]
    while stack:
        name, expanded = stack.pop()
        if not name or name in boundary or name in done:
            continue
        if name in weights:
            constants[name] = numpy_helper.to_array(weights[name])
            done.add(name)
            continue
        node = producer[name]
        if expanded:
            nodes.append(node)
            done.update(node.output)
            continue
        stack.append((name, True))
        stack.extend((parent, False) for parent in node.input)

    unsupported = sorted({n.op_type for n in nodes} - SUPPORTED_OPS)
    if unsupported:
        raise ValueError(f"unsupported operations in the decoder graph: {', '.join(unsupported)}")

    grouped = {n.input[1]: 1 for n in nodes if n.op_type == "ConvTranspose"}
    steps = []
    for node in nodes:
        attrs = {a.name: helper.get_attribute_value(a) for a in node.attribute}
        attrs = {k: v.decode() if isinstance(v, bytes) else v for k, v in attrs.items()}
        attrs = {k: list(v) if hasattr(v, "__iter__") and not isinstance(v, str) else v for k, v in attrs.items()}
        if node.input[1:] and node.input[1] in grouped:
            grouped[node.input[1]] = attrs.get("group", 1)
        steps.append({"op": node.op_type, "in": list(node.input), "out": node.output[0], "attrs": attrs})

    # MLX convolutions are channel-last, so every rank-3 tensor is stored that way throughout.
    tensors, names, small = {}, {}, {}
    for index, (name, value) in enumerate(constants.items()):
        if value.size <= 8:
            small[name] = value.ravel().tolist()
        if value.dtype.kind != "f":
            continue
        if name in grouped:
            value = value.transpose(1, 2, 0) if grouped[name] == 1 else value.transpose(0, 2, 1)
        elif value.ndim == 3:
            value = value.transpose(0, 2, 1)
        names[name] = f"c{index}"
        tensors[f"c{index}"] = mx.array(np.ascontiguousarray(value)).astype(mx.float16)
    mx.save_safetensors(os.path.join(out_dir, "decoder.safetensors"), tensors)
    with open(os.path.join(out_dir, "decoder.json"), "w", encoding="utf-8") as f:
        json.dump({"version": BUNDLE_VERSION, "output": SPECTRUM, "tensors": names, "values": small, "steps": steps}, f)


class Decoder:
    """Executes the decoder graph with MLX. Use it from one thread only."""

    # Evaluate every few convolutions: holding every intermediate would take gigabytes of memory.
    EVAL_EVERY = 3
    AXIS = {0: 0, 1: 2, 2: 1}  # logical (N, C, T) axis -> stored (N, T, C) axis

    def __init__(self, bundle_dir):
        import mlx.core as mx

        self.mx = mx
        with open(os.path.join(bundle_dir, "decoder.json"), encoding="utf-8") as f:
            graph = json.load(f)
        if graph.get("version") != BUNDLE_VERSION:
            raise ValueError(f"GPU bundle version {graph.get('version')} is not {BUNDLE_VERSION}")
        tensors = mx.load(os.path.join(bundle_dir, "decoder.safetensors"))
        self.constants = {name: tensors[key] for name, key in graph["tensors"].items()}
        mx.eval(list(self.constants.values()))
        self.values = graph["values"]
        self.steps = graph["steps"]
        self.output = graph["output"]
        last_use = {}
        for index, step in enumerate(self.steps):
            for name in step["in"]:
                last_use[name] = index
        for index, step in enumerate(self.steps):
            step["free"] = [n for n in set(step["in"]) if last_use[n] == index and n not in self.constants]
        mx.set_cache_limit(256 * 1024 * 1024)

    def __call__(self, feeds):
        """Half precision first; the rare input that overflows it is redone in full precision."""
        import numpy as np

        for dtype in (self.mx.float16, self.mx.float32):
            result = self._run(feeds, dtype)
            if np.isfinite(result).all():
                return result
        raise ValueError("the GPU decoder produced invalid audio")

    def _run(self, feeds, dtype):
        import numpy as np

        mx, axis_of, values = self.mx, self.AXIS, self.values
        env = dict(self.constants)
        for name, value in feeds.items():
            array = mx.array(value)
            env[name] = (array.transpose(0, 2, 1) if array.ndim == 3 else array).astype(dtype)

        convolutions = 0
        for step in self.steps:
            op, inputs, attrs = step["op"], step["in"], step["attrs"]
            x = env[inputs[0]]
            channel_last = x.ndim == 3

            if op in ("Conv", "ConvTranspose", "Gemm"):
                x = x.astype(dtype)
                weight = env[inputs[1]].astype(dtype)
                if op == "Conv":
                    y = mx.conv1d(
                        x, weight, stride=attrs["strides"][0], padding=attrs["pads"][0],
                        dilation=attrs["dilations"][0], groups=attrs["group"],
                    )  # fmt: skip
                elif op == "ConvTranspose":
                    y = mx.conv_transpose1d(
                        x, weight, stride=attrs["strides"][0], padding=attrs["pads"][0],
                        output_padding=(attrs.get("output_padding") or [0])[0], groups=attrs["group"],
                    )  # fmt: skip
                else:
                    y = x @ (weight.T if attrs.get("transB") else weight)
                if len(inputs) > 2:
                    y = y + env[inputs[2]].astype(dtype)
            elif op == "Add":
                y = x + env[inputs[1]]
            elif op == "Mul":
                y = x * env[inputs[1]]
            elif op == "Sub":
                y = x - env[inputs[1]]
            elif op == "Div":
                y = x / env[inputs[1]]
            elif op == "Pow":
                y = x * x if values[inputs[1]][0] == 2 else x ** env[inputs[1]]
            elif op == "Sqrt":
                y = mx.sqrt(x)
            elif op == "Sin":
                y = mx.sin(x)
            elif op == "LeakyRelu":
                y = mx.maximum(x, x * attrs["alpha"])
            elif op == "ReduceMean":
                # Normalisation statistics overflow half precision, so they use full precision.
                axes = [int(a) % x.ndim for a in (attrs.get("axes") or values[inputs[1]])]
                y = mx.mean(
                    x.astype(mx.float32),
                    axis=[axis_of[a] for a in axes] if channel_last else axes,
                    keepdims=bool(attrs.get("keepdims", 1)),
                )
            elif op == "Unsqueeze":
                axis = int((values[inputs[1]] if len(inputs) > 1 else attrs["axes"])[0])
                y = x[:, None, :] if axis in (2, -1) else x[:, :, None]
            elif op == "Slice":
                start, stop = int(values[inputs[1]][0]), int(values[inputs[2]][0])
                axis = int(values[inputs[3]][0]) % x.ndim
                axis = axis_of[axis] if channel_last else axis
                index = [slice(None)] * x.ndim
                index[axis] = slice(start, min(stop, x.shape[axis]))
                y = x[tuple(index)]
            elif op == "Concat":
                parts = [env[name] for name in inputs]
                y = mx.concatenate(parts, axis=axis_of[attrs["axis"] % 3] if channel_last else attrs["axis"])
            elif op == "Resize":
                y = mx.repeat(x, int(round(values[inputs[2]][2])), axis=1)
            elif op == "Pad":
                before, after = int(values[inputs[1]][2]), int(values[inputs[1]][5])
                parts = [x[:, i : i + 1] for i in range(before, 0, -1)] + [x]
                parts += [x[:, x.shape[1] - 1 - i : x.shape[1] - i] for i in range(1, after + 1)]
                y = mx.concatenate(parts, axis=1)
            else:
                raise ValueError(f"unsupported operation {op}")

            env[step["out"]] = y
            for name in step["free"]:
                env.pop(name, None)
            if op in ("Conv", "ConvTranspose"):
                convolutions += 1
                if convolutions % self.EVAL_EVERY == 0:
                    mx.eval(y)

        result = env[self.output].astype(mx.float32).transpose(0, 2, 1)
        mx.eval(result)
        return np.array(result)


class GpuSession:
    """Stands in for the onnxruntime session used by kokoro-onnx. Safe to call from several threads:
    the CPU parts run in the caller's thread, the decoder in one dedicated GPU thread, so the next
    sentence's CPU work overlaps the current sentence's GPU work."""

    def __init__(self, model_path, bundle_dir, threads=0):
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = threads if threads > 0 else 3
        # Spinning threads would steal CPU from the rest of the machine between sentences.
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        providers = ["CPUExecutionProvider"]
        self._model_path = model_path
        self._front = ort.InferenceSession(os.path.join(bundle_dir, "front.onnx"), options, providers=providers)
        self._tail = ort.InferenceSession(os.path.join(bundle_dir, "tail.onnx"), options, providers=providers)
        self._front_names = [o.name for o in self._front.get_outputs()]
        self._tail_input = self._tail.get_inputs()[0].name
        self._gpu = ThreadPoolExecutor(max_workers=1, thread_name_prefix="kokoro-gpu")
        self._decoder = self._gpu.submit(Decoder, bundle_dir).result()

    def get_inputs(self):
        return self._front.get_inputs()

    def get_outputs(self):
        return self._tail.get_outputs()

    def get_modelmeta(self):
        return self._front.get_modelmeta()

    def get_providers(self):
        return ["MLX", "CPUExecutionProvider"]

    def run(self, _outputs, inputs, _options=None):
        feeds = dict(zip(self._front_names, self._front.run(None, inputs)))
        feeds["style"] = inputs["style"]
        try:
            spectrum = self._gpu.submit(self._decoder, feeds).result()
        except Exception as exc:
            raise GpuError(f"GPU narration failed: {exc}") from exc
        return self._tail.run(None, {self._tail_input: spectrum})


def check(model_path, voices_path, bundle_dir, threads=0):
    """Speak fixed sentences with the original model and with the GPU, and compare them."""
    import numpy as np
    import onnxruntime as ort
    from kokoro_onnx import Kokoro

    options = ort.SessionOptions()
    if threads > 0:
        options.intra_op_num_threads = threads
    cpu = Kokoro.from_session(
        ort.InferenceSession(model_path, options, providers=["CPUExecutionProvider"]), voices_path
    )
    gpu = Kokoro.from_session(GpuSession(model_path, bundle_dir, threads), voices_path)
    speak = {"voice": "af_heart", "speed": 1.0, "lang": "en-us", "trim": False}
    gpu.create("Ready.", **speak)  # compile the GPU kernels before timing anything

    audio = cpu_seconds = gpu_seconds = 0.0
    worst = float("inf")
    for sentence in CHECK_SENTENCES:
        started = time.time()
        expected, rate = cpu.create(sentence, **speak)
        cpu_seconds += time.time() - started
        started = time.time()
        actual, _ = gpu.create(sentence, **speak)
        gpu_seconds += time.time() - started
        if len(expected) != len(actual):
            raise ValueError(f"GPU audio is {len(actual)} samples long, expected {len(expected)}")
        noise = float(((expected - actual) ** 2).sum())
        worst = min(worst, 10 * np.log10(float((expected**2).sum()) / max(noise, 1e-12)))
        audio += len(actual) / rate
    return {
        "snrDb": round(float(worst), 1),
        "audioMs": round(audio * 1000),
        "cpuMs": round(cpu_seconds * 1000),
        "gpuMs": round(gpu_seconds * 1000),
    }


def main():
    parser = argparse.ArgumentParser(description="Prepare Kokoro's decoder for the Apple GPU")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("build", "check"):
        sub = commands.add_parser(name)
        sub.add_argument("--model", required=True)
        if name == "build":
            sub.add_argument("--out", required=True)
        else:
            sub.add_argument("--voices", required=True)
            sub.add_argument("--bundle", required=True)
            sub.add_argument("--threads", type=int, default=0)
    args = parser.parse_args()
    try:
        if args.command == "build":
            build(args.model, args.out)
            result = {"version": BUNDLE_VERSION}
        else:
            result = check(args.model, args.voices, args.bundle, args.threads)
        print(json.dumps({"ok": True, **result}), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}), flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()

"""
Local fallback video background removal for omp edit_video.

Runs entirely locally using FFmpeg + ONNX Runtime (DirectML if available, else CPU).
- mode="person": Uses RobustVideoMatting (RVM) MobileNetV3 ONNX (~15 MB, auto-downloaded once).
- mode="general": Uses rembg (ONNX) if installed, otherwise falls back to RVM ONNX with a warning.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

RVM_ONNX_URL = (
    "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/"
    "rvm_mobilenetv3_fp32.onnx"
)


def log_progress(msg: str) -> None:
    print(f"[PROGRESS] {msg}", file=sys.stderr, flush=True)


def parse_hex_color(hex_color: str) -> tuple[int, int, int]:
    cleaned = hex_color.strip().lstrip("#")
    if len(cleaned) != 6:
        return (0, 255, 0)
    try:
        return (int(cleaned[0:2], 16), int(cleaned[2:4], 16), int(cleaned[4:6], 16))
    except ValueError:
        return (0, 255, 0)


def probe_video(input_path: str) -> tuple[int, int, float, bool]:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate",
        "-of",
        "csv=p=0",
        input_path,
    ]
    out = subprocess.check_output(cmd, text=True).strip().splitlines()[0]
    w_str, h_str, fps_str = out.split(",")
    width, height = int(w_str), int(h_str)
    if "/" in fps_str:
        num, den = fps_str.split("/")
        fps = float(num) / float(den) if float(den) != 0 else 30.0
    else:
        fps = float(fps_str)

    audio_check = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_type",
            "-of",
            "csv=p=0",
            input_path,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    has_audio = bool(audio_check.stdout.strip())
    return width, height, fps, has_audio


def ensure_rvm_model(cache_dir: Path) -> Path:
    cache_dir.mkdir(parents=True, exist_ok=True)
    model_path = cache_dir / "rvm_mobilenetv3_fp32.onnx"
    if model_path.exists() and model_path.stat().st_size > 1_000_000:
        return model_path

    log_progress("Downloading RVM MobileNetV3 ONNX model (~15 MB) to local cache...")
    tmp_path = model_path.with_suffix(".tmp")
    urllib.request.urlretrieve(RVM_ONNX_URL, tmp_path)
    tmp_path.replace(model_path)
    return model_path


def build_output_ffmpeg_cmd(
    output_path: str,
    input_path: str,
    width: int,
    height: int,
    fps: float,
    output_format: str,
    has_audio: bool,
) -> list[str]:
    in_pix_fmt = "rgba" if output_format in ("webm", "prores") else "rgb24"
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-f",
        "rawvideo",
        "-vcodec",
        "rawvideo",
        "-s",
        f"{width}x{height}",
        "-pix_fmt",
        in_pix_fmt,
        "-r",
        f"{fps:.6f}",
        "-i",
        "-",
    ]

    if has_audio and output_format != "matte":
        cmd.extend(["-i", input_path, "-map", "0:v:0", "-map", "1:a:0?"])

    if output_format == "webm":
        cmd.extend(
            [
                "-c:v",
                "libvpx-vp9",
                "-pix_fmt",
                "yuva420p",
                "-crf",
                "30",
                "-b:v",
                "0",
                "-deadline",
                "realtime",
                "-cpu-used",
                "5",
                "-auto-alt-ref",
                "0",
            ]
        )
        if has_audio:
            cmd.extend(["-c:a", "libopus", "-b:a", "128k"])
    elif output_format == "prores":
        cmd.extend(
            [
                "-c:v",
                "prores_ks",
                "-profile:v",
                "4444",
                "-pix_fmt",
                "yuva444p10le",
            ]
        )
        if has_audio:
            cmd.extend(["-c:a", "aac", "-b:a", "192k"])
    else:
        cmd.extend(
            [
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-crf",
                "18",
                "-preset",
                "fast",
            ]
        )
        if has_audio and output_format != "matte":
            cmd.extend(["-c:a", "aac", "-b:a", "192k"])

    cmd.append(output_path)
    return cmd


def main() -> int:
    parser = argparse.ArgumentParser(description="Local video background removal")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--mode", choices=["person", "general"], default="person")
    parser.add_argument(
        "--format",
        dest="output_format",
        choices=["webm", "prores", "greenscreen", "matte"],
        default="webm",
    )
    parser.add_argument("--bg-color", default="#00FF00")
    parser.add_argument("--max-width", type=int, default=None)
    parser.add_argument("--fps", type=float, default=None)
    parser.add_argument("--enhance-dark", action="store_true", default=False)
    args = parser.parse_args()

    try:
        import numpy as np
        import onnxruntime as ort
    except ImportError as exc:
        print(
            f"Missing local dependency: {exc}. Install with: pip install onnxruntime numpy",
            file=sys.stderr,
        )
        return 2

    orig_w, orig_h, orig_fps, has_audio = probe_video(args.input)
    fps = float(args.fps) if args.fps and args.fps > 0 else orig_fps

    if args.max_width and orig_w > args.max_width:
        scale = args.max_width / orig_w
        width = int(round(orig_w * scale))
        height = int(round(orig_h * scale))
    else:
        width, height = orig_w, orig_h

    width = max(2, width - (width % 2))
    height = max(2, height - (height % 2))

    bg_rgb = np.array(parse_hex_color(args.bg_color), dtype=np.float32)

    available_providers = ort.get_available_providers()
    preferred = [
        p
        for p in ("CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider")
        if p in available_providers
    ] or ["CPUExecutionProvider"]

    use_rembg = False
    rembg_session = None
    rvm_session = None
    model_used = "rvm_mobilenetv3_fp32.onnx"

    if args.mode == "general":
        try:
            from PIL import Image  # noqa: F401
            from rembg import new_session, remove  # noqa: F401

            log_progress("Loading local rembg (isnet-general-use) session...")
            rembg_session = new_session("isnet-general-use", providers=preferred)
            use_rembg = True
            model_used = "rembg:isnet-general-use"
        except ImportError:
            log_progress(
                "rembg not installed locally; falling back to RVM ONNX (install rembg + pillow for general objects)."
            )

    if not use_rembg:
        cache_dir = Path(os.environ.get("OMP_EDIT_VIDEO_CACHE", Path.home() / ".cache" / "omp-edit-video"))
        model_path = ensure_rvm_model(cache_dir)
        log_progress(f"Loading RVM ONNX ({preferred[0]})...")
        rvm_session = ort.InferenceSession(str(model_path), providers=preferred)

    vf_filters = []
    if width != orig_w or height != orig_h:
        vf_filters.append(f"scale={width}:{height}")
    if args.fps and args.fps > 0:
        vf_filters.append(f"fps={fps:.6f}")

    dec_cmd = ["ffmpeg", "-v", "error", "-i", args.input]
    if vf_filters:
        dec_cmd.extend(["-vf", ",".join(vf_filters)])
    dec_cmd.extend(["-f", "rawvideo", "-pix_fmt", "rgb24", "-"])

    enc_cmd = build_output_ffmpeg_cmd(
        args.output, args.input, width, height, fps, args.output_format, has_audio
    )

    decoder = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE)
    encoder = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)
    frame_bytes = width * height * 3
    frame_count = 0

    try:
        if use_rembg:
            from PIL import Image
            from rembg import remove

            while True:
                raw = decoder.stdout.read(frame_bytes)
                if len(raw) < frame_bytes:
                    break
                frame_np = np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
                rgba_img = remove(Image.fromarray(frame_np), session=rembg_session)
                rgba = np.array(rgba_img.convert("RGBA"), dtype=np.uint8)

                if args.output_format in ("webm", "prores"):
                    out_frame = rgba
                elif args.output_format == "matte":
                    m = rgba[:, :, 3]
                    out_frame = np.stack([m, m, m], axis=2)
                else:
                    alpha = rgba[:, :, 3:4].astype(np.float32) / 255.0
                    comp = rgba[:, :, :3].astype(np.float32) * alpha + bg_rgb * (1.0 - alpha)
                    out_frame = np.clip(comp, 0, 255).astype(np.uint8)

                encoder.stdin.write(out_frame.tobytes())
                frame_count += 1
                if frame_count % 30 == 0:
                    log_progress(f"Processed {frame_count} frames locally...")
        else:
            rec = [np.zeros([1, 1, 1, 1], dtype=np.float32)] * 4
            downsample_ratio = np.array([min(512 / max(width, height), 1.0)], dtype=np.float32)

            while True:
                raw = decoder.stdout.read(frame_bytes)
                if len(raw) < frame_bytes:
                    break
                frame_np = np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
                src_orig = frame_np.astype(np.float32).transpose(2, 0, 1)[None, ...] / 255.0
                src = np.power(np.clip(src_orig, 1e-6, 1.0), 0.55) if args.enhance_dark else src_orig

                fgr, pha, *rec = rvm_session.run(
                    [],
                    {
                        "src": src,
                        "r1i": rec[0],
                        "r2i": rec[1],
                        "r3i": rec[2],
                        "r4i": rec[3],
                        "downsample_ratio": downsample_ratio,
                    },
                )

                alpha = np.clip(pha[0, 0], 0.0, 1.0)
                fg = (
                    frame_np
                    if args.enhance_dark
                    else (np.clip(fgr[0].transpose(1, 2, 0), 0.0, 1.0) * 255.0).astype(np.uint8)
                )

                if args.output_format in ("webm", "prores"):
                    alpha_u8 = (alpha * 255.0).astype(np.uint8)[..., None]
                    out_frame = np.concatenate([fg, alpha_u8], axis=2)
                elif args.output_format == "matte":
                    m = (alpha * 255.0).astype(np.uint8)
                    out_frame = np.stack([m, m, m], axis=2)
                else:
                    a3 = alpha[..., None]
                    comp = fg.astype(np.float32) * a3 + bg_rgb * (1.0 - a3)
                    out_frame = np.clip(comp, 0, 255).astype(np.uint8)

                encoder.stdin.write(out_frame.tobytes())
                frame_count += 1
                if frame_count % 30 == 0:
                    log_progress(f"Processed {frame_count} frames locally...")
    finally:
        if decoder.stdout:
            decoder.stdout.close()
        if encoder.stdin:
            encoder.stdin.close()
        decoder.wait()
        enc_code = encoder.wait()
        if enc_code != 0:
            print(f"FFmpeg encoder exited with code {enc_code}", file=sys.stderr)
            return enc_code

    print(
        json.dumps(
            {
                "output_path": args.output,
                "frames": frame_count,
                "width": width,
                "height": height,
                "fps": round(fps, 3),
                "provider": preferred[0],
                "model": model_used,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

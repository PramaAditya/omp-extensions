"""
Modal GPU backend for omp edit_video -> remove_video_bg.

Deploy once:
    modal deploy modal_backend/bg_remove_app.py

Then copy the printed web endpoint URL into your .env as:
    MODAL_BG_REMOVE_URL=https://<your-workspace>--omp-edit-video-bg-remove-remove-bg-endpoint.modal.run
    # Optional shared secret:
    MODAL_BG_REMOVE_TOKEN=<your-secret>
"""

import os
import subprocess
import tempfile
from pathlib import Path
from typing import Literal

import modal

APP_NAME = "omp-edit-video-bg-remove"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libgl1", "libglib2.0-0")
    .pip_install(
        "torch==2.5.1",
        "torchvision==0.20.1",
        "numpy>=1.26,<2.2",
        "pillow>=10.0",
        "fastapi[standard]>=0.115",
        "python-multipart>=0.0.9",
        "transformers>=4.46,<5.0",
        "timm>=1.0",
        "kornia>=0.7",
        "einops>=0.8",
    )
)

app = modal.App(APP_NAME, image=image)
model_cache = modal.Volume.from_name("omp-edit-video-models", create_if_missing=True)

CACHE_DIR = "/models"
app = modal.App(APP_NAME, image=image)
model_cache = modal.Volume.from_name("omp-edit-video-models", create_if_missing=True)

with image.imports():
    from fastapi import File, Header, HTTPException, Response, UploadFile
def _parse_hex_color(hex_color: str) -> tuple[int, int, int]:
    cleaned = hex_color.strip().lstrip("#")
    if len(cleaned) != 6:
        return (0, 255, 0)
    try:
        return (int(cleaned[0:2], 16), int(cleaned[2:4], 16), int(cleaned[4:6], 16))
    except ValueError:
        return (0, 255, 0)


def _probe_video(input_path: str) -> tuple[int, int, float, bool]:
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


def _build_output_ffmpeg_cmd(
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
                "28",
                "-b:v",
                "0",
                "-deadline",
                "realtime",
                "-cpu-used",
                "4",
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
        # greenscreen or matte -> mp4 H.264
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


@app.cls(
    gpu="L4",
    timeout=600,
    scaledown_window=120,
    volumes={CACHE_DIR: model_cache},
)
class VideoBgRemover:
    @modal.enter()
    def setup(self):
        import torch

        os.environ["TORCH_HOME"] = f"{CACHE_DIR}/torch"
        os.environ["HF_HOME"] = f"{CACHE_DIR}/hf"
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self._rvm = None
        self._birefnet = None

    def _get_rvm(self):
        if self._rvm is None:
            import torch

            self._rvm = (
                torch.hub.load("PeterL1n/RobustVideoMatting", "resnet50", trust_repo=True)
                .eval()
                .to(self.device)
            )
            model_cache.commit()
        return self._rvm

    def _get_birefnet(self):
        if self._birefnet is None:
            from transformers import AutoModelForImageSegmentation

            model = AutoModelForImageSegmentation.from_pretrained(
                "ZhengPeng7/BiRefNet",
                trust_remote_code=True,
            )
            model.eval().to(self.device)
            if self.device.type == "cuda":
                model.half()
            self._birefnet = model
            model_cache.commit()
        return self._birefnet

    @modal.method()
    def process_video(
        self,
        video_bytes: bytes,
        mode: Literal["person", "general"] = "person",
        output_format: Literal["webm", "prores", "greenscreen", "matte"] = "webm",
        bg_color: str = "#00FF00",
        max_width: int | None = None,
        target_fps: float | None = None,
        enhance_dark: bool = False,
    ) -> bytes:
        import numpy as np
        import torch

        ext_map = {"webm": ".webm", "prores": ".mov", "greenscreen": ".mp4", "matte": ".mp4"}
        out_ext = ext_map.get(output_format, ".webm")
        bg_rgb = np.array(_parse_hex_color(bg_color), dtype=np.float32)

        with tempfile.TemporaryDirectory() as tmpdir:
            in_path = str(Path(tmpdir) / "input.mp4")
            out_path = str(Path(tmpdir) / f"output{out_ext}")
            Path(in_path).write_bytes(video_bytes)

            orig_w, orig_h, orig_fps, has_audio = _probe_video(in_path)
            fps = float(target_fps) if target_fps and target_fps > 0 else orig_fps

            if max_width and orig_w > max_width:
                scale = max_width / orig_w
                width = int(round(orig_w * scale))
                height = int(round(orig_h * scale))
            else:
                width, height = orig_w, orig_h

            # Ensure even dimensions for video codecs
            width = max(2, width - (width % 2))
            height = max(2, height - (height % 2))

            vf_filters = []
            if width != orig_w or height != orig_h:
                vf_filters.append(f"scale={width}:{height}")
            if target_fps and target_fps > 0:
                vf_filters.append(f"fps={fps:.6f}")

            dec_cmd = ["ffmpeg", "-v", "error", "-i", in_path]
            if vf_filters:
                dec_cmd.extend(["-vf", ",".join(vf_filters)])
            dec_cmd.extend(["-f", "rawvideo", "-pix_fmt", "rgb24", "-"])

            enc_cmd = _build_output_ffmpeg_cmd(
                out_path, in_path, width, height, fps, output_format, has_audio
            )

            decoder = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE)
            encoder = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)
            frame_bytes = width * height * 3

            try:
                if mode == "person":
                    rvm = self._get_rvm()
                    rec = [None] * 4
                    downsample_ratio = min(512 / max(width, height), 1.0)
                    with torch.no_grad():
                        while True:
                            raw = decoder.stdout.read(frame_bytes)
                            if len(raw) < frame_bytes:
                                break
                            frame_np = np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
                            src_orig = (
                                torch.from_numpy(frame_np)
                                .to(self.device, dtype=torch.float32)
                                .permute(2, 0, 1)
                                .unsqueeze(0)
                                / 255.0
                            )
                            src = src_orig.clamp(1e-6, 1.0).pow(0.55) if enhance_dark else src_orig
                            fgr, pha, *rec = rvm(src, *rec, downsample_ratio)
                            alpha = pha[0, 0].clamp(0, 1).cpu().numpy()
                            fg = (
                                frame_np
                                if enhance_dark
                                else (fgr[0].permute(1, 2, 0).clamp(0, 1).cpu().numpy() * 255.0).astype(
                                    np.uint8
                                )
                            )

                            if output_format in ("webm", "prores"):
                                alpha_u8 = (alpha * 255.0).astype(np.uint8)[..., None]
                                out_frame = np.concatenate([fg, alpha_u8], axis=2)
                            elif output_format == "matte":
                                m = (alpha * 255.0).astype(np.uint8)
                                out_frame = np.stack([m, m, m], axis=2)
                            else:
                                a3 = alpha[..., None]
                                comp = fg.astype(np.float32) * a3 + bg_rgb * (1.0 - a3)
                                out_frame = np.clip(comp, 0, 255).astype(np.uint8)

                            encoder.stdin.write(out_frame.tobytes())
                else:
                    import torch.nn.functional as F

                    birefnet = self._get_birefnet()
                    mean = torch.tensor([0.485, 0.456, 0.406], device=self.device).view(1, 3, 1, 1)
                    std = torch.tensor([0.229, 0.224, 0.225], device=self.device).view(1, 3, 1, 1)
                    if self.device.type == "cuda":
                        mean = mean.half()
                        std = std.half()

                    with torch.inference_mode():
                        while True:
                            raw = decoder.stdout.read(frame_bytes)
                            if len(raw) < frame_bytes:
                                break
                            frame_np = np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
                            src = (
                                torch.from_numpy(frame_np)
                                .to(self.device, dtype=torch.float16 if self.device.type == "cuda" else torch.float32)
                                .permute(2, 0, 1)
                                .unsqueeze(0)
                                / 255.0
                            )
                            inp = F.interpolate(src, size=(1024, 1024), mode="bilinear", align_corners=False)
                            inp = (inp - mean) / std
                            preds = birefnet(inp)[-1].sigmoid()
                            alpha_t = F.interpolate(
                                preds.float(), size=(height, width), mode="bilinear", align_corners=False
                            )
                            alpha = alpha_t[0, 0].clamp(0, 1).cpu().numpy()

                            if output_format in ("webm", "prores"):
                                alpha_u8 = (alpha * 255.0).astype(np.uint8)[..., None]
                                out_frame = np.concatenate([frame_np, alpha_u8], axis=2)
                            elif output_format == "matte":
                                m = (alpha * 255.0).astype(np.uint8)
                                out_frame = np.stack([m, m, m], axis=2)
                            else:
                                a3 = alpha[..., None]
                                comp = frame_np.astype(np.float32) * a3 + bg_rgb * (1.0 - a3)
                                out_frame = np.clip(comp, 0, 255).astype(np.uint8)

                            encoder.stdin.write(out_frame.tobytes())
            finally:
                if decoder.stdout:
                    decoder.stdout.close()
                if encoder.stdin:
                    encoder.stdin.close()
                decoder.wait()
                enc_code = encoder.wait()
                if enc_code != 0:
                    raise RuntimeError(f"FFmpeg encoder exited with code {enc_code}")

            return Path(out_path).read_bytes()


@app.function(timeout=600)
@modal.fastapi_endpoint(method="POST")
async def remove_bg_endpoint(
    file: UploadFile = File(...),
    mode: str = "person",
    output_format: str = "webm",
    bg_color: str = "#00FF00",
    max_width: int | None = None,
    fps: float | None = None,
    enhance_dark: bool = False,
    authorization: str | None = Header(default=None),
):
    expected_token = os.environ.get("MODAL_BG_REMOVE_TOKEN")
    if expected_token:
        provided = (authorization or "").removeprefix("Bearer ").strip()
        if provided != expected_token:
            raise HTTPException(status_code=401, detail="Invalid bearer token")

    video_bytes = await file.read()
    if not video_bytes:
        raise HTTPException(status_code=400, detail="Empty video upload")

    remover = VideoBgRemover()
    result_bytes = remover.process_video.remote(
        video_bytes=video_bytes,
        mode=mode if mode in ("person", "general") else "person",
        output_format=output_format
        if output_format in ("webm", "prores", "greenscreen", "matte")
        else "webm",
        bg_color=bg_color,
        max_width=max_width,
        target_fps=fps,
        enhance_dark=enhance_dark,
    )

    mime_map = {
        "webm": "video/webm",
        "prores": "video/quicktime",
        "greenscreen": "video/mp4",
        "matte": "video/mp4",
    }
    return Response(content=result_bytes, media_type=mime_map.get(output_format, "video/webm"))

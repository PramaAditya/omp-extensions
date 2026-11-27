"""
Modal GPU backend for omp edit_video -> clean_audio (DeepFilterNet3).

Deploy once:
    modal deploy extensions/edit_video/modal_backend/audio_clean_app.py

Then copy the printed web endpoint URL into extensions/edit_video/.env as:
    MODAL_AUDIO_CLEAN_URL=https://<your-workspace>--omp-edit-video-audio-clean-clean-audio-endpoint.modal.run
"""

import os
import tempfile
from pathlib import Path

import modal

APP_NAME = "omp-edit-video-audio-clean"
CACHE_DIR = "/models"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install(
        "torch==2.5.1",
        "torchaudio==2.5.1",
        "deepfilternet>=0.5.6",
        "soundfile>=0.12",
        "fastapi[standard]>=0.115",
        "python-multipart>=0.0.9",
    )
)

app = modal.App(APP_NAME, image=image)
model_cache = modal.Volume.from_name("omp-edit-video-models", create_if_missing=True)

with image.imports():
    from fastapi import File, Header, HTTPException, Response, UploadFile


@app.cls(
    gpu="T4",
    timeout=300,
    scaledown_window=120,
    volumes={CACHE_DIR: model_cache},
)
class AudioCleaner:
    @modal.enter()
    def setup(self):
        import sys
        import types
        import torchaudio

        if "torchaudio.backend" not in sys.modules:
            backend_mod = types.ModuleType("torchaudio.backend")
            common_mod = types.ModuleType("torchaudio.backend.common")
            common_mod.AudioMetaData = getattr(torchaudio, "AudioMetaData", object)
            backend_mod.common = common_mod
            sys.modules["torchaudio.backend"] = backend_mod
            sys.modules["torchaudio.backend.common"] = common_mod

        os.environ["XDG_CACHE_HOME"] = f"{CACHE_DIR}/xdg"
        import df.logger
        import df.utils

        df.utils.get_commit_hash = lambda: None
        df.logger.get_commit_hash = lambda: None
        from df.enhance import init_df
        self.model, self.df_state, _ = init_df(log_file=None)

    @modal.method()
    def denoise_wav(self, wav_bytes: bytes) -> bytes:
        from df.enhance import enhance, load_audio, save_audio

        with tempfile.TemporaryDirectory() as tmpdir:
            in_path = Path(tmpdir) / "in.wav"
            out_path = Path(tmpdir) / "out.wav"
            in_path.write_bytes(wav_bytes)

            audio, _ = load_audio(str(in_path), sr=self.df_state.sr())
            enhanced = enhance(self.model, self.df_state, audio)
            save_audio(str(out_path), enhanced, self.df_state.sr())
            return out_path.read_bytes()


@app.function(timeout=300)
@modal.fastapi_endpoint(method="POST")
async def clean_audio_endpoint(
    file: UploadFile = File(...),
    authorization: str | None = Header(default=None),
):
    expected_token = os.environ.get("MODAL_AUDIO_CLEAN_TOKEN") or os.environ.get("MODAL_BG_REMOVE_TOKEN")
    if expected_token:
        provided = (authorization or "").removeprefix("Bearer ").strip()
        if provided != expected_token:
            raise HTTPException(status_code=401, detail="Invalid bearer token")

    wav_bytes = await file.read()
    if not wav_bytes:
        raise HTTPException(status_code=400, detail="Empty audio upload")

    cleaner = AudioCleaner()
    result_bytes = cleaner.denoise_wav.remote(wav_bytes)
    return Response(content=result_bytes, media_type="audio/wav")

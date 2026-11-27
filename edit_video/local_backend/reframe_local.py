#!/usr/bin/env python3
"""
Local smart_reframe engine for omp edit_video.
100% offline/local using OpenCV YuNet ONNX (230 KB, auto-downloaded once) + FFmpeg.

Modes:
  - follow:         Virtual cameraman (deadzone + smooth pan + scene-cut snap + Rule of Thirds)
  - locked:         Tripod-steady median framing per scene (ideal for talking-head / vertical cleanup)
  - active_speaker: Multi-person podcast camera switching via lip-motion + hysteresis (or transcribe_media speakerSegments)
  - split:          Multi-person podcast stacked split-screen (2-up vertical stack, or 3-up 1+2 grid)

Outputs:
  - video:     Hyperframe-ready MP4 (CFR, GOP 15, H.264 yuv420p, +faststart, original audio preserved)
  - keyframes: Lightweight JSON timeline for Hyperframe CSS/Canvas animation (zero video re-encode)
  - both:      Both MP4 and JSON
"""

import argparse
import json
import math
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Any

import cv2
import numpy as np

YUNET_URL = (
    "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/"
    "face_detection_yunet_2023mar.onnx"
)
YUNET_FILENAME = "face_detection_yunet_2023mar.onnx"


def log_progress(msg: str) -> None:
    print(f"[PROGRESS] {msg}", file=sys.stderr, flush=True)


def get_cache_dir() -> Path:
    d = Path.home() / ".cache" / "omp_edit_video"
    d.mkdir(parents=True, exist_ok=True)
    return d


def ensure_yunet_model() -> Path:
    model_path = get_cache_dir() / YUNET_FILENAME
    if not model_path.exists() or model_path.stat().st_size < 100_000:
        log_progress("Downloading OpenCV YuNet face model (~230 KB) to local cache...")
        tmp = model_path.with_suffix(".tmp")
        urllib.request.urlretrieve(YUNET_URL, tmp)
        tmp.replace(model_path)
    return model_path


def parse_aspect_ratio(aspect: str) -> tuple[int, int]:
    parts = aspect.strip().split(":")
    if len(parts) != 2:
        raise ValueError(f"Invalid aspect ratio: {aspect!r} (expected W:H like 9:16)")
    w, h = int(parts[0]), int(parts[1])
    if w <= 0 or h <= 0:
        raise ValueError(f"Aspect ratio must be positive: {aspect!r}")
    return w, h


def probe_video(path: str) -> dict[str, Any]:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        path,
    ]
    out = subprocess.check_output(cmd, text=True)
    info = json.loads(out)
    vstream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    astream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    if not vstream:
        raise RuntimeError("No video stream found")

    width = int(vstream["width"])
    height = int(vstream["height"])
    num, _, den = str(vstream.get("r_frame_rate", "30/1")).partition("/")
    fps = float(num) / float(den) if den and float(den) != 0 else float(num or 30)
    if fps <= 0 or fps > 240:
        fps = 30.0
    duration = float(vstream.get("duration") or info.get("format", {}).get("duration") or 0.0)
    return {
        "width": width,
        "height": height,
        "fps": fps,
        "duration": duration,
        "has_audio": astream is not None,
    }


def compute_crop_size(src_w: int, src_h: int, ar_w: int, ar_h: int, zoom: float) -> tuple[int, int]:
    target_ar = ar_w / ar_h
    src_ar = src_w / src_h
    if src_ar >= target_ar:
        crop_h = src_h / zoom
        crop_w = crop_h * target_ar
    else:
        crop_w = src_w / zoom
        crop_h = crop_w / target_ar
    cw = max(16, min(src_w, int(round(crop_w / 2) * 2)))
    ch = max(16, min(src_h, int(round(crop_h / 2) * 2)))
    return cw, ch


def compute_output_size(ar_w: int, ar_h: int, target_width: int | None, crop_w: int, crop_h: int) -> tuple[int, int]:
    if target_width is not None:
        out_w = max(16, int(round(target_width / 2) * 2))
        out_h = max(16, int(round((out_w * ar_h / ar_w) / 2) * 2))
        return out_w, out_h
    # Sensible defaults for standard ratios
    if (ar_w, ar_h) == (9, 16):
        return 1080, 1920
    if (ar_w, ar_h) == (4, 5):
        return 1080, 1350
    if (ar_w, ar_h) == (1, 1):
        return 1080, 1080
    if (ar_w, ar_h) == (16, 9):
        return 1920, 1080
    return crop_w, crop_h


def clamp_crop_box(cx: float, cy: float, crop_w: int, crop_h: int, src_w: int, src_h: int) -> tuple[int, int]:
    x = int(round(cx - crop_w / 2.0))
    y = int(round(cy - crop_h / 2.0))
    x = max(0, min(src_w - crop_w, x))
    y = max(0, min(src_h - crop_h, y))
    return x, y


def detect_faces_and_motion(
    input_path: str,
    meta: dict[str, Any],
    sample_fps: float,
    score_threshold: float = 0.55,
) -> list[dict[str, Any]]:
    """Sample video at sample_fps using FFmpeg pipe, run YuNet face+landmark detection, scene cuts, and mouth motion."""
    model_path = ensure_yunet_model()
    src_w, src_h = meta["width"], meta["height"]
    # Downscale for fast CPU analysis (preserve aspect ratio)
    det_w = min(640, src_w)
    det_h = max(64, int(round((det_w * src_h / src_w) / 2) * 2))
    scale_x = src_w / det_w
    scale_y = src_h / det_h

    detector = cv2.FaceDetectorYN.create(
        str(model_path),
        "",
        (det_w, det_h),
        score_threshold=score_threshold,
        nms_threshold=0.3,
        top_k=10,
    )

    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        input_path,
        "-vf",
        f"fps={sample_fps},scale={det_w}:{det_h}",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None

    frame_bytes = det_w * det_h * 3
    samples: list[dict[str, Any]] = []
    prev_gray: np.ndarray | None = None
    prev_hist: np.ndarray | None = None
    idx = 0

    try:
        while True:
            raw = proc.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            bgr = np.frombuffer(raw, dtype=np.uint8).reshape(det_h, det_w, 3)
            gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
            t = idx / sample_fps

            # Scene cut check via histogram correlation
            hist = cv2.calcHist([gray], [0], None, [32], [0, 256])
            cv2.normalize(hist, hist)
            is_cut = False
            if prev_hist is not None:
                corr = float(cv2.compareHist(prev_hist, hist, cv2.HISTCMP_CORREL))
                if corr < 0.55:
                    is_cut = True
            prev_hist = hist

            # Face detection
            _, raw_faces = detector.detect(bgr)
            faces: list[dict[str, Any]] = []
            if raw_faces is not None:
                for row in raw_faces:
                    fx, fy, fw, fh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
                    if fw < 8 or fh < 8:
                        continue
                    eye_y = (float(row[5]) + float(row[7])) / 2.0
                    mouth_x1, mouth_y1 = float(row[10]), float(row[11])
                    mouth_x2, mouth_y2 = float(row[12]), float(row[13])
                    score = float(row[14])

                    # Mouth motion energy vs previous gray frame
                    lip_energy = 0.0
                    if prev_gray is not None and not is_cut:
                        mx_c = (mouth_x1 + mouth_x2) / 2.0
                        my_c = (mouth_y1 + mouth_y2) / 2.0
                        mw = max(8.0, abs(mouth_x2 - mouth_x1) * 1.4, fw * 0.38)
                        mh = max(8.0, fh * 0.25)
                        x0 = max(0, int(mx_c - mw / 2))
                        y0 = max(0, int(my_c - mh / 2))
                        x1 = min(det_w, int(mx_c + mw / 2))
                        y1 = min(det_h, int(my_c + mh / 2))
                        if x1 > x0 + 2 and y1 > y0 + 2:
                            diff = cv2.absdiff(gray[y0:y1, x0:x1], prev_gray[y0:y1, x0:x1])
                            lip_energy = float(np.mean(diff))

                    faces.append(
                        {
                            "cx": (fx + fw / 2.0) * scale_x,
                            "cy": (fy + fh / 2.0) * scale_y,
                            "eye_y": eye_y * scale_y,
                            "w": fw * scale_x,
                            "h": fh * scale_y,
                            "area": (fw * scale_x) * (fh * scale_y),
                            "score": score,
                            "lip_energy": lip_energy,
                        }
                    )
                faces.sort(key=lambda f: f["cx"])

            # Motion centroid fallback (useful when speaker turns away during a lecture)
            motion_cx: float | None = None
            motion_cy: float | None = None
            if prev_gray is not None and not is_cut:
                diff = cv2.absdiff(gray, prev_gray)
                _, mask = cv2.threshold(diff, 18, 255, cv2.THRESH_BINARY)
                ys, xs = np.nonzero(mask)
                if len(xs) > 40:
                    motion_cx = float(np.median(xs)) * scale_x
                    motion_cy = float(np.median(ys)) * scale_y

            samples.append(
                {
                    "t": round(t, 4),
                    "cut": is_cut,
                    "faces": faces,
                    "motion_cx": motion_cx,
                    "motion_cy": motion_cy,
                }
            )
            prev_gray = gray
            idx += 1
            if idx % 100 == 0:
                log_progress(f"Analyzed {t:.1f}s of video...")
    finally:
        if proc.stdout:
            proc.stdout.close()
        proc.wait()

    return samples


def desired_center_from_face(face: dict[str, Any], crop_h: int, headroom: float) -> tuple[float, float]:
    """Place eye line at `headroom` (e.g. 0.35) from top of crop box."""
    cx = face["cx"]
    # crop_top = eye_y - headroom * crop_h  =>  crop_center_y = crop_top + crop_h/2
    cy = face["eye_y"] + (0.5 - headroom) * crop_h
    return cx, cy


def cluster_speaker_slots(samples: list[dict[str, Any]], max_slots: int = 3) -> list[dict[str, float]]:
    """
    Find persistent speaker X/Y slots sorted left-to-right using simple 1D K-means / gap clustering
    across all detected faces in the segment.
    """
    all_faces = [f for s in samples for f in s["faces"]]
    if not all_faces:
        return []

    # Estimate typical simultaneous face count (90th percentile of non-zero face counts)
    counts = [len(s["faces"]) for s in samples if s["faces"]]
    target_k = min(max_slots, max(1, int(round(float(np.percentile(counts, 85))))))

    xs = np.array([f["cx"] for f in all_faces], dtype=np.float32)
    # Initialize centroids evenly across observed range
    if target_k == 1:
        centroids = np.array([float(np.median(xs))], dtype=np.float32)
    else:
        lo, hi = float(np.percentile(xs, 10)), float(np.percentile(xs, 90))
        if hi - lo < 40:
            centroids = np.array([float(np.median(xs))], dtype=np.float32)
            target_k = 1
        else:
            centroids = np.linspace(lo, hi, target_k, dtype=np.float32)
            for _ in range(12):
                dists = np.abs(xs[:, None] - centroids[None, :])
                labels = np.argmin(dists, axis=1)
                new_c = centroids.copy()
                for k in range(target_k):
                    pts = xs[labels == k]
                    if len(pts) > 0:
                        new_c[k] = float(np.median(pts))
                if np.allclose(new_c, centroids, atol=1.0):
                    break
                centroids = new_c

    centroids = np.sort(centroids)
    slots: list[dict[str, float]] = []
    for k, c_x in enumerate(centroids):
        member_faces = [
            f for f in all_faces if int(np.argmin(np.abs(centroids - f["cx"]))) == k
        ]
        if not member_faces:
            continue
        slots.append(
            {
                "slot": len(slots),
                "cx": float(np.median([f["cx"] for f in member_faces])),
                "eye_y": float(np.median([f["eye_y"] for f in member_faces])),
                "cy": float(np.median([f["cy"] for f in member_faces])),
            }
        )
    return slots


def split_into_scenes(samples: list[dict[str, Any]]) -> list[list[int]]:
    scenes: list[list[int]] = []
    cur: list[int] = []
    for i, s in enumerate(samples):
        if s["cut"] and cur:
            scenes.append(cur)
            cur = [i]
        else:
            cur.append(i)
    if cur:
        scenes.append(cur)
    return scenes


def build_follow_or_locked_track(
    samples: list[dict[str, Any]],
    mode: str,
    src_w: int,
    src_h: int,
    crop_w: int,
    crop_h: int,
    headroom: float,
    deadzone_ratio: float,
    smoothing: float,
) -> list[dict[str, Any]]:
    scenes = split_into_scenes(samples)
    keyframes: list[dict[str, Any]] = [None] * len(samples)  # type: ignore

    for scene_indices in scenes:
        # Pick primary subject per sample in this scene
        raw_targets: list[tuple[float, float] | None] = []
        last_pos: tuple[float, float] | None = None
        for idx in scene_indices:
            s = samples[idx]
            if s["faces"]:
                # Choose largest face, biased slightly toward proximity to last_pos
                if last_pos is None:
                    best = max(s["faces"], key=lambda f: f["area"])
                else:
                    best = max(
                        s["faces"],
                        key=lambda f: f["area"] / (1.0 + abs(f["cx"] - last_pos[0]) / max(src_w, 1)),
                    )
                pos = desired_center_from_face(best, crop_h, headroom)
                last_pos = pos
                raw_targets.append(pos)
            elif s["motion_cx"] is not None and s["motion_cy"] is not None:
                pos = (
                    s["motion_cx"],
                    last_pos[1] if last_pos is not None else s["motion_cy"],
                )
                last_pos = pos
                raw_targets.append(pos)
            else:
                raw_targets.append(last_pos)

        valid_targets = [p for p in raw_targets if p is not None]
        default_pos = (
            (float(np.median([p[0] for p in valid_targets])), float(np.median([p[1] for p in valid_targets])))
            if valid_targets
            else (src_w / 2.0, src_h / 2.0)
        )

        if mode == "locked":
            cx, cy = default_pos
            x, y = clamp_crop_box(cx, cy, crop_w, crop_h, src_w, src_h)
            for k_i, idx in enumerate(scene_indices):
                keyframes[idx] = {
                    "t": samples[idx]["t"],
                    "cut": k_i == 0 and samples[idx]["cut"],
                    "crop": {"x": x, "y": y, "w": crop_w, "h": crop_h},
                    "norm": {"cx": round((x + crop_w / 2) / src_w, 4), "cy": round((y + crop_h / 2) / src_h, 4)},
                }
        else:
            # Virtual Cameraman: deadzone + exponential smoothing
            cur_cx, cur_cy = valid_targets[0] if valid_targets else default_pos
            dz_x = crop_w * deadzone_ratio
            dz_y = crop_h * (deadzone_ratio * 0.75)
            alpha = max(0.05, min(0.95, 1.0 - smoothing))

            for k_i, idx in enumerate(scene_indices):
                tgt = raw_targets[k_i] or (cur_cx, cur_cy)
                dx = tgt[0] - cur_cx
                dy = tgt[1] - cur_cy
                if abs(dx) > dz_x:
                    target_x = tgt[0] - math.copysign(dz_x, dx)
                    cur_cx += alpha * (target_x - cur_cx)
                if abs(dy) > dz_y:
                    target_y = tgt[1] - math.copysign(dz_y, dy)
                    cur_cy += alpha * (target_y - cur_cy)

                x, y = clamp_crop_box(cur_cx, cur_cy, crop_w, crop_h, src_w, src_h)
                keyframes[idx] = {
                    "t": samples[idx]["t"],
                    "cut": k_i == 0 and samples[idx]["cut"],
                    "crop": {"x": x, "y": y, "w": crop_w, "h": crop_h},
                    "norm": {"cx": round((x + crop_w / 2) / src_w, 4), "cy": round((y + crop_h / 2) / src_h, 4)},
                }

    return keyframes


def build_active_speaker_track(
    samples: list[dict[str, Any]],
    src_w: int,
    src_h: int,
    crop_w: int,
    crop_h: int,
    headroom: float,
    min_hold_sec: float,
    speaker_segments: list[dict[str, Any]] | None,
    speaker_slots_map: dict[str, int] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, float]]]:
    slots = cluster_speaker_slots(samples, max_slots=3)
    if not slots:
        # No faces detected at all -> fall back to center locked
        x, y = clamp_crop_box(src_w / 2.0, src_h / 2.0, crop_w, crop_h, src_w, src_h)
        kfs = [
            {
                "t": s["t"],
                "cut": s["cut"],
                "speaker": 0,
                "crop": {"x": x, "y": y, "w": crop_w, "h": crop_h},
                "norm": {"cx": round((x + crop_w / 2) / src_w, 4), "cy": round((y + crop_h / 2) / src_h, 4)},
            }
            for s in samples
        ]
        return kfs, slots

    num_slots = len(slots)
    slot_xs = np.array([sl["cx"] for sl in slots], dtype=np.float32)

    # Per-sample lip motion energy per slot
    slot_energy = np.zeros((len(samples), num_slots), dtype=np.float32)
    slot_pos: list[list[tuple[float, float] | None]] = [[None] * num_slots for _ in samples]
    for i, s in enumerate(samples):
        for f in s["faces"]:
            k = int(np.argmin(np.abs(slot_xs - f["cx"])))
            if f["lip_energy"] >= slot_energy[i, k]:
                slot_energy[i, k] = f["lip_energy"]
                slot_pos[i][k] = desired_center_from_face(f, crop_h, headroom)

    # Smooth lip energy over ~0.6s window
    win = 3
    smooth_energy = np.zeros_like(slot_energy)
    for k in range(num_slots):
        kernel = np.ones(win, dtype=np.float32) / win
        smooth_energy[:, k] = np.convolve(slot_energy[:, k], kernel, mode="same")

    # Optional diarization mapping (from transcribe_media speakerSegments)
    resolved_label_to_slot: dict[str, int] = {}
    if speaker_segments:
        if speaker_slots_map:
            for lbl, idx in speaker_slots_map.items():
                resolved_label_to_slot[str(lbl)] = max(0, min(num_slots - 1, int(idx)))
        else:
            # Auto-correlate speaker labels to left-to-right face slots via lip energy
            labels = sorted({str(seg.get("speaker", "0")) for seg in speaker_segments})
            used_slots: set[int] = set()
            for lbl in labels:
                scores = np.zeros(num_slots, dtype=np.float32)
                for seg in speaker_segments:
                    if str(seg.get("speaker", "0")) != lbl:
                        continue
                    st, en = float(seg["start"]), float(seg["end"])
                    for i, s in enumerate(samples):
                        if st <= s["t"] <= en:
                            scores += smooth_energy[i]
                order = [int(k) for k in np.argsort(-scores)]
                chosen = next((k for k in order if k not in used_slots), order[0])
                used_slots.add(chosen)
                resolved_label_to_slot[lbl] = chosen

    # Decide active slot per sample with hysteresis
    active_slot = 0
    last_switch_t = -999.0
    switch_margin = 1.35
    keyframes: list[dict[str, Any]] = []

    for i, s in enumerate(samples):
        t = s["t"]
        chosen_by_diarization: int | None = None
        if speaker_segments:
            for seg in speaker_segments:
                if float(seg["start"]) <= t <= float(seg["end"]):
                    lbl = str(seg.get("speaker", "0"))
                    chosen_by_diarization = resolved_label_to_slot.get(lbl)
                    break

        prev_slot = active_slot
        if chosen_by_diarization is not None:
            if chosen_by_diarization != active_slot and (t - last_switch_t >= min_hold_sec or i == 0):
                active_slot = chosen_by_diarization
                last_switch_t = t
        elif num_slots > 1:
            best_k = int(np.argmax(smooth_energy[i]))
            cur_e = float(smooth_energy[i, active_slot])
            best_e = float(smooth_energy[i, best_k])
            if (
                best_k != active_slot
                and best_e > max(1.5, cur_e * switch_margin)
                and (t - last_switch_t >= min_hold_sec)
            ):
                active_slot = best_k
                last_switch_t = t

        pos = slot_pos[i][active_slot]
        if pos is None:
            sl = slots[active_slot]
            pos = (sl["cx"], sl["eye_y"] + (0.5 - headroom) * crop_h)
        else:
            # Blend 85% slot median + 15% instantaneous face to keep tripod-steady podcast framing
            sl = slots[active_slot]
            sl_cy = sl["eye_y"] + (0.5 - headroom) * crop_h
            pos = (0.85 * sl["cx"] + 0.15 * pos[0], 0.85 * sl_cy + 0.15 * pos[1])

        x, y = clamp_crop_box(pos[0], pos[1], crop_w, crop_h, src_w, src_h)
        keyframes.append(
            {
                "t": t,
                "cut": bool(s["cut"] or active_slot != prev_slot),
                "speaker": active_slot,
                "crop": {"x": x, "y": y, "w": crop_w, "h": crop_h},
                "norm": {"cx": round((x + crop_w / 2) / src_w, 4), "cy": round((y + crop_h / 2) / src_h, 4)},
            }
        )

    return keyframes, slots


def build_split_layout(
    samples: list[dict[str, Any]],
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
    split_count: int | None,
    headroom: float,
) -> list[dict[str, Any]]:
    max_slots = split_count if split_count in (2, 3) else 3
    slots = cluster_speaker_slots(samples, max_slots=max_slots)

    n = split_count if split_count in (2, 3) else (3 if len(slots) >= 3 else 2)
    # Fill missing slots evenly across frame width
    if len(slots) < n:
        slots = [
            {
                "slot": k,
                "cx": src_w * ((k + 0.5) / n),
                "eye_y": src_h * 0.35,
                "cy": src_h * 0.45,
            }
            for k in range(n)
        ]
    else:
        slots = slots[:n]

    panels: list[dict[str, Any]] = []
    if n == 2:
        half_h = (out_h // 2) // 2 * 2
        panel_specs = [
            (slots[0], 0, 0, out_w, half_h),
            (slots[1], 0, half_h, out_w, out_h - half_h),
        ]
    else:
        # 3-speaker layout: top full-width (speaker 0), bottom 2 side-by-side (speakers 1 & 2)
        half_h = (out_h // 2) // 2 * 2
        half_w = (out_w // 2) // 2 * 2
        panel_specs = [
            (slots[0], 0, 0, out_w, half_h),
            (slots[1], 0, half_h, half_w, out_h - half_h),
            (slots[2], half_w, half_h, out_w - half_w, out_h - half_h),
        ]

    for idx, (sl, dst_x, dst_y, dst_w, dst_h) in enumerate(panel_specs):
        # Compute source crop matching panel aspect ratio, centered on speaker face
        panel_ar = dst_w / dst_h
        # Keep crop width reasonable so panels don't overlap excessively on 2-3 person wide shots
        max_crop_w = int(src_w / (1.45 if n == 2 else 1.7))
        crop_w = min(src_w, max(64, max_crop_w))
        crop_h = int(round(crop_w / panel_ar))
        if crop_h > src_h:
            crop_h = src_h
            crop_w = int(round(crop_h * panel_ar))
        crop_w = max(16, min(src_w, crop_w // 2 * 2))
        crop_h = max(16, min(src_h, crop_h // 2 * 2))

        cy = sl["eye_y"] + (0.5 - headroom) * crop_h
        sx, sy = clamp_crop_box(sl["cx"], cy, crop_w, crop_h, src_w, src_h)
        panels.append(
            {
                "speaker": idx,
                "src": {"x": sx, "y": sy, "w": crop_w, "h": crop_h},
                "dst": {"x": dst_x, "y": dst_y, "w": dst_w, "h": dst_h},
            }
        )
    return panels


def crop_to_capcut_transform(
    crop: dict[str, int],
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
) -> dict[str, float]:
    """
    Convert pixel crop box {x, y, w, h} on source (src_w, src_h) into native CapCut
    canvas transform values for canvas (out_w, out_h):
      - uniform_scale: multiplier over CapCut's default contain-fit
      - position_x / position_y: half-canvas units (-1..1 = half canvas; +Y is up)
    """
    fit_scale = min(out_w / max(src_w, 1), out_h / max(src_h, 1))
    scale = max(out_w / max(crop["w"] * fit_scale, 1e-6), out_h / max(crop["h"] * fit_scale, 1e-6))
    cx = crop["x"] + crop["w"] / 2.0
    cy = crop["y"] + crop["h"] / 2.0
    pos_x = -2.0 * (cx - src_w / 2.0) / max(crop["w"], 1)
    pos_y = 2.0 * (cy - src_h / 2.0) / max(crop["h"], 1)
    return {
        "uniform_scale": round(scale, 4),
        "position_x": round(pos_x, 4),
        "position_y": round(pos_y, 4),
    }


def build_capcut_export(
    keyframes: list[dict[str, Any]],
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
    target_fps: float,
) -> dict[str, Any]:
    """Attach per-keyframe `capcut` transform and build deduplicated 1-to-1 `capcut keyframe --batch` JSONL entries."""
    batch: list[dict[str, Any]] = []
    prev_vals: dict[str, float] = {}
    n = len(keyframes)

    for i, kf in enumerate(keyframes):
        cc = crop_to_capcut_transform(kf["crop"], src_w, src_h, out_w, out_h)
        kf["capcut"] = cc
        next_is_cut = (i + 1 < n) and bool(keyframes[i + 1].get("cut"))
        t_str = f"{kf['t']:.3f}s" if kf["t"] > 0 else "0"

        for prop in ("uniform_scale", "position_x", "position_y"):
            val = cc[prop]
            changed = (prop not in prev_vals) or (abs(val - prev_vals[prop]) >= 0.002)
            if changed or next_is_cut or i == n - 1:
                entry: dict[str, Any] = {"property": prop, "time": t_str, "value": str(val)}
                if next_is_cut:
                    entry["easing"] = "hold"
                batch.append(entry)
                prev_vals[prop] = val

    return {
        "canvas": {"width": out_w, "height": out_h, "fps": target_fps},
        "keyframesBatch": batch,
        "applyHint": "jq -c '.capcut.keyframesBatch[]' <this.json> | capcut keyframe <project> <segment_id> --batch",
    }


def interpolate_crop(keyframes: list[dict[str, Any]], t: float) -> tuple[int, int, int, int]:
    if not keyframes:
        raise ValueError("Empty keyframes")
    if len(keyframes) == 1 or t <= keyframes[0]["t"]:
        c = keyframes[0]["crop"]
        return c["x"], c["y"], c["w"], c["h"]
    if t >= keyframes[-1]["t"]:
        c = keyframes[-1]["crop"]
        return c["x"], c["y"], c["w"], c["h"]

    # Binary search
    lo, hi = 0, len(keyframes) - 1
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if keyframes[mid]["t"] <= t:
            lo = mid
        else:
            hi = mid

    k0, k1 = keyframes[lo], keyframes[hi]
    if k1.get("cut"):
        c = k0["crop"]
        return c["x"], c["y"], c["w"], c["h"]

    dt = k1["t"] - k0["t"]
    frac = (t - k0["t"]) / dt if dt > 1e-6 else 0.0
    c0, c1 = k0["crop"], k1["crop"]
    x = int(round(c0["x"] + frac * (c1["x"] - c0["x"])))
    y = int(round(c0["y"] + frac * (c1["y"] - c0["y"])))
    return x, y, c0["w"], c0["h"]


def render_reframed_video(
    input_path: str,
    output_path: str,
    meta: dict[str, Any],
    out_w: int,
    out_h: int,
    target_fps: float,
    mode: str,
    keyframes: list[dict[str, Any]] | None,
    panels: list[dict[str, Any]] | None,
) -> int:
    src_w, src_h = meta["width"], meta["height"]
    has_audio = meta["has_audio"]

    dec_cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        input_path,
        "-vf",
        f"fps={target_fps}",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-",
    ]

    enc_cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-s",
        f"{out_w}x{out_h}",
        "-r",
        str(target_fps),
        "-i",
        "-",
    ]
    if has_audio:
        enc_cmd += ["-i", input_path, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-shortest"]
    else:
        enc_cmd += ["-an"]

    enc_cmd += [
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "15",
        "-keyint_min",
        "15",
        "-sc_threshold",
        "0",
        "-movflags",
        "+faststart",
        output_path,
    ]

    decoder = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    encoder = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    assert decoder.stdout is not None and encoder.stdin is not None

    frame_bytes = src_w * src_h * 3
    frame_idx = 0

    try:
        while True:
            raw = decoder.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape(src_h, src_w, 3)
            t = frame_idx / target_fps

            if mode == "split" and panels:
                canvas = np.zeros((out_h, out_w, 3), dtype=np.uint8)
                for p in panels:
                    s, d = p["src"], p["dst"]
                    patch = frame[s["y"] : s["y"] + s["h"], s["x"] : s["x"] + s["w"]]
                    resized = cv2.resize(patch, (d["w"], d["h"]), interpolation=cv2.INTER_LANCZOS4)
                    canvas[d["y"] : d["y"] + d["h"], d["x"] : d["x"] + d["w"]] = resized
                out_frame = canvas
            else:
                assert keyframes is not None
                x, y, cw, ch = interpolate_crop(keyframes, t)
                x = max(0, min(src_w - cw, x))
                y = max(0, min(src_h - ch, y))
                patch = frame[y : y + ch, x : x + cw]
                out_frame = (
                    patch
                    if (cw == out_w and ch == out_h)
                    else cv2.resize(patch, (out_w, out_h), interpolation=cv2.INTER_LANCZOS4)
                )

            encoder.stdin.write(out_frame.tobytes())
            frame_idx += 1
            if frame_idx % 90 == 0:
                log_progress(f"Rendered {frame_idx} frames ({t:.1f}s)...")
    finally:
        if decoder.stdout:
            decoder.stdout.close()
        if encoder.stdin:
            encoder.stdin.close()
        decoder.wait()
        enc_code = encoder.wait()
        if enc_code != 0:
            err = encoder.stderr.read().decode("utf-8", errors="ignore") if encoder.stderr else ""
            raise RuntimeError(f"FFmpeg encoder failed (exit {enc_code}): {err[-400:]}")

    return frame_idx


def main() -> int:
    parser = argparse.ArgumentParser(description="Local smart_reframe engine for omp edit_video")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-video", default=None)
    parser.add_argument("--output-keyframes", default=None)
    parser.add_argument("--mode", choices=["follow", "locked", "active_speaker", "split"], default="follow")
    parser.add_argument("--aspect", default="9:16")
    parser.add_argument("--target-width", type=int, default=None)
    parser.add_argument("--fps", type=float, default=None)
    parser.add_argument("--sample-fps", type=float, default=5.0)
    parser.add_argument("--zoom", type=float, default=1.0)
    parser.add_argument("--headroom", type=float, default=0.35)
    parser.add_argument("--deadzone", type=float, default=0.12)
    parser.add_argument("--smoothing", type=float, default=0.80)
    parser.add_argument("--min-hold-sec", type=float, default=1.8)
    parser.add_argument("--split-count", type=int, default=None)
    parser.add_argument("--speaker-segments-json", default=None)
    parser.add_argument("--speaker-slots-json", default=None)
    args = parser.parse_args()

    meta = probe_video(args.input)
    ar_w, ar_h = parse_aspect_ratio(args.aspect)
    target_fps = args.fps if args.fps else round(meta["fps"], 3)
    crop_w, crop_h = compute_crop_size(meta["width"], meta["height"], ar_w, ar_h, max(1.0, args.zoom))
    out_w, out_h = compute_output_size(ar_w, ar_h, args.target_width, crop_w, crop_h)

    log_progress(
        f"Tracking subjects in {Path(args.input).name} ({meta['width']}x{meta['height']} @ {meta['fps']:.1f}fps, mode={args.mode})..."
    )
    samples = detect_faces_and_motion(args.input, meta, sample_fps=args.sample_fps)
    if not samples:
        raise RuntimeError("Could not decode any frames from input video")

    speaker_segments = json.loads(args.speaker_segments_json) if args.speaker_segments_json else None
    speaker_slots_map = json.loads(args.speaker_slots_json) if args.speaker_slots_json else None

    keyframes: list[dict[str, Any]] | None = None
    panels: list[dict[str, Any]] | None = None
    detected_slots: list[dict[str, float]] = []

    if args.mode in ("follow", "locked"):
        keyframes = build_follow_or_locked_track(
            samples,
            mode=args.mode,
            src_w=meta["width"],
            src_h=meta["height"],
            crop_w=crop_w,
            crop_h=crop_h,
            headroom=args.headroom,
            deadzone_ratio=args.deadzone,
            smoothing=args.smoothing,
        )
    elif args.mode == "active_speaker":
        keyframes, detected_slots = build_active_speaker_track(
            samples,
            src_w=meta["width"],
            src_h=meta["height"],
            crop_w=crop_w,
            crop_h=crop_h,
            headroom=args.headroom,
            min_hold_sec=args.min_hold_sec,
            speaker_segments=speaker_segments,
            speaker_slots_map=speaker_slots_map,
        )
    else:
        panels = build_split_layout(
            samples,
            src_w=meta["width"],
            src_h=meta["height"],
            out_w=out_w,
            out_h=out_h,
            split_count=args.split_count,
            headroom=args.headroom,
        )

    cuts = [s["t"] for s in samples if s["cut"]]
    faces_found_frames = sum(1 for s in samples if s["faces"])

    if args.output_keyframes:
        payload: dict[str, Any] = {
            "version": 1,
            "mode": args.mode,
            "input": {"width": meta["width"], "height": meta["height"], "fps": meta["fps"], "duration": meta["duration"]},
            "output": {"width": out_w, "height": out_h, "fps": target_fps, "aspect": args.aspect},
            "cuts": cuts,
        }
        if keyframes is not None:
            payload["capcut"] = build_capcut_export(
                keyframes,
                src_w=meta["width"],
                src_h=meta["height"],
                out_w=out_w,
                out_h=out_h,
                target_fps=target_fps,
            )
            payload["keyframes"] = keyframes
        if panels is not None:
            payload["panels"] = panels
        if detected_slots:
            payload["speakerSlots"] = detected_slots
        Path(args.output_keyframes).parent.mkdir(parents=True, exist_ok=True)
        Path(args.output_keyframes).write_text(json.dumps(payload, indent=2), encoding="utf-8")

    rendered_frames = 0
    if args.output_video:
        Path(args.output_video).parent.mkdir(parents=True, exist_ok=True)
        log_progress(f"Rendering {out_w}x{out_h} @ {target_fps:.1f}fps ({args.mode})...")
        rendered_frames = render_reframed_video(
            input_path=args.input,
            output_path=args.output_video,
            meta=meta,
            out_w=out_w,
            out_h=out_h,
            target_fps=target_fps,
            mode=args.mode,
            keyframes=keyframes,
            panels=panels,
        )

    summary = {
        "mode": args.mode,
        "input": {"width": meta["width"], "height": meta["height"], "fps": round(meta["fps"], 2)},
        "output": {"width": out_w, "height": out_h, "fps": round(target_fps, 2), "aspect": args.aspect},
        "samplesAnalyzed": len(samples),
        "facesDetectedSamples": faces_found_frames,
        "sceneCuts": len(cuts),
        "speakerSlots": len(detected_slots) if detected_slots else (len(panels) if panels else 1),
        "renderedFrames": rendered_frames,
        "outputVideo": args.output_video,
        "outputKeyframes": args.output_keyframes,
    }
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

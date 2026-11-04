import os
import re
import socket
import sys
import tempfile
import threading
import winsound
import ctypes
import requests
from pynput import keyboard

if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

# ==========================================
# SINGLE INSTANCE LOCK (SINGLETON)
# ==========================================
# Try to bind to a local high-numbered port.
# If it fails, it means another instance of this script is already running!
try:
    # We create a socket and bind it to localhost on port 65432
    _lock_socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    _lock_socket.bind(("127.0.0.1", 65432))
    # Note: We must keep _lock_socket open in memory. Do not close it!
except OSError:
    # Port is already in use, meaning global_dictation is already active
    print("ℹ️ Global Dictation is already running in another background instance. Exiting silently.")
    sys.exit(0)

# ==========================================
# CONFIGURATION
# ==========================================
def _load_elevenlabs_api_key():
    env_paths = [
        os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"),
        os.path.join(os.path.expanduser("~"), ".omp", "agent", ".env"),
    ]
    for env_path in env_paths:
        if os.path.exists(env_path):
            try:
                with open(env_path, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if line.startswith("ELEVENLABS_API_KEY="):
                            return line.split("=", 1)[1].strip().strip('"').strip("'")
            except Exception:
                pass
    return os.environ.get("ELEVENLABS_API_KEY", "")

ELEVENLABS_API_KEY = _load_elevenlabs_api_key()
API_URL = "https://api.elevenlabs.io/v1/speech-to-text"
MODEL_ID = "scribe_v1"  # "scribe_v1" for high quality multilingual, or "scribe_v1_base" for faster/cheaper

# Recording settings (16kHz mono is optimized for speech APIs)
SAMPLE_RATE = 16000  
CHANNELS = 1         

# Keyboard simulation controller
kb_controller = keyboard.Controller()

# ==========================================
# WINDOWS SYSTEM TRAY ICON (DECOUPLED)
# ==========================================
import subprocess
STATE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".state.txt")
def update_tray_state(state):
    try:
        with open(STATE_FILE, "w") as f:
            f.write(state)
    except Exception:
        pass
def launch_tray_process():
    # Write initial state
    update_tray_state("idle")
    # Launch the separate tray process in windowless background mode
    try:
        tray_script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dictation_tray.py")
        # On Windows, CREATE_NO_WINDOW (0x08000000) prevents any CMD window flashes
        subprocess.Popen(["pythonw", tray_script], creationflags=0x08000000)
    except Exception as e:
        print(f"Failed to start tray: {e}")
# Launch the decoupled tray process immediately
launch_tray_process()
# State variables & file paths
is_recording = False
ffmpeg_process = None
temp_file_path = os.path.join(tempfile.gettempdir(), "dictation_rec.wav")

# ==========================================
# GENTLE AUDIO NOTIFICATION SYSTEM
# ==========================================
def play_tone(frequency, duration_ms, volume=0.03):
    """Fallback: Play an ultra-smooth, quiet sine wave tone using sounddevice."""
    try:
        sample_rate = 16000
        duration_sec = duration_ms / 1000.0
        t = np.linspace(0, duration_sec, int(sample_rate * duration_sec), endpoint=False)
        wave = np.sin(2 * np.pi * frequency * t)
        
        # Apply a smooth fade envelope to make it sound gentle (prevents ear-fatiguing pop clicks)
        fade_len = int(sample_rate * min(0.02, duration_sec / 2))
        envelope = np.ones_like(wave)
        if len(wave) > fade_len * 2:
            envelope[:fade_len] = np.linspace(0, 1, fade_len)
            envelope[-fade_len:] = np.linspace(1, 0, fade_len)
            
        sd.play(wave * envelope * volume, sample_rate)
    except:
        pass

def play_sound(filename, fallback_freq, fallback_duration_ms, volume_level=120):
    """Play ElevenLabs MP3 natively on Windows at a soft volume, with automated sine fallback."""
    try:
        folder = os.path.dirname(os.path.abspath(__file__))
        filepath = os.path.join(folder, filename)
        
        if os.path.exists(filepath):
            # Terminate and close any active instances of this file in MCI to avoid overlaps
            ctypes.windll.winmm.mciSendStringW(f"stop {filename}", None, 0, 0)
            ctypes.windll.winmm.mciSendStringW(f"close {filename}", None, 0, 0)
            
            # Open file
            ctypes.windll.winmm.mciSendStringW(f'open "{filepath}" alias {filename}', None, 0, 0)
            
            # Set extremely soft volume (Scale is 0 to 1000. 120 is approx ~12% volume)
            ctypes.windll.winmm.mciSendStringW(f"setaudio {filename} volume to {volume_level}", None, 0, 0)
            
            # Play asynchronously
            ctypes.windll.winmm.mciSendStringW(f"play {filename} from 0", None, 0, 0)
        else:
            # Fall back to beautiful soft synthesized tone
            play_tone(fallback_freq, fallback_duration_ms)
    except Exception:
        # Hardware motherboard beep fallback
        try:
            winsound.Beep(fallback_freq, fallback_duration_ms)
        except:
            pass

def beep_start():
    play_sound("start.mp3", 1000, 150)

def beep_stop():
    play_sound("stop.mp3", 800, 160)

def beep_success():
    play_sound("success.mp3", 1200, 200)

def beep_error():
    play_sound("cancel.mp3", 400, 400)

def start_recording():
    global is_recording, ffmpeg_process
    is_recording = True
    beep_start()
    print("🎤 Recording started...")
    update_tray_state("recording")
    # Pre-clean any existing temp file
    try:
        if os.path.exists(temp_file_path):
            os.remove(temp_file_path)
    except:
        pass
    cmd = [
        "ffmpeg", "-y",
        "-f", "dshow",
        "-i", "audio=Microphone Array (Senary Audio)",
        "-ar", "16000",
        "-ac", "1",
        temp_file_path
    ]
    try:
        # CREATE_NO_WINDOW (0x08000000) avoids flashing CMD window
        ffmpeg_process = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=0x08000000
        )
    except Exception as e:
        print(f"Failed to start FFmpeg: {e}")
def stop_and_process():
    global is_recording, ffmpeg_process
    is_recording = False
    beep_stop()
    print("🛑 Recording stopped. Processing...")
    update_tray_state("processing")
    if ffmpeg_process:
        try:
            # Send 'q' to FFmpeg's stdin to exit cleanly
            ffmpeg_process.communicate(b'q', timeout=2)
        except Exception:
            try:
                ffmpeg_process.terminate()
            except:
                pass
        ffmpeg_process = None
    if not os.path.exists(temp_file_path) or os.path.getsize(temp_file_path) < 1000:
        print("⚠️ No audio captured.")
        beep_error()
        update_tray_state("idle")
        return
    # Upload and type in a separate thread
    threading.Thread(target=upload_and_type, args=(temp_file_path,), daemon=True).start()
def upload_and_type(wav_path):
    try:
        print("📤 Uploading to ElevenLabs...")
        headers = {
            "xi-api-key": ELEVENLABS_API_KEY
        }
        files = {
            "file": ("audio.wav", open(wav_path, "rb"), "audio/wav")
        }
        data = {
            "model_id": MODEL_ID
        }
        response = requests.post(API_URL, headers=headers, files=files, data=data)
        if response.status_code != 200:
            raise Exception(f"ElevenLabs API Error {response.status_code}: {response.text}")
        result = response.json()
        text = result.get("text", "").strip()
        # Clean up any bracketed [] or parenthesized () background noise
        if text:
            text = re.sub(r'\[.*?\]', '', text)
            text = re.sub(r'\(.*?\)', '', text)
            text = re.sub(r'\s+', ' ', text).strip()
        if text:
            print(f"✍️ Transcribed text: {text}")
            beep_success()
            kb_controller.type(text)
        else:
            print("⚠️ Transcription was empty or filtered out.")
            beep_error()
    except Exception as e:
        print(f"❌ Error: {e}", file=sys.stderr)
        beep_error()
    finally:
        update_tray_state("idle")
        try:
            if os.path.exists(wav_path):
                os.remove(wav_path)
        except:
            pass

def on_hotkey():
    """Triggered globally when Ctrl+Alt+Space is pressed."""
    if not is_recording:
        start_recording()
    else:
        stop_and_process()

def cancel_recording():
    """Triggered globally when Ctrl+Alt+Escape is pressed to abort recording."""
    global is_recording, ffmpeg_process
    if is_recording:
        is_recording = False
        if ffmpeg_process:
            try:
                ffmpeg_process.terminate()
            except:
                pass
            ffmpeg_process = None
        # Play a distinct low descending cancel sound (custom MP3 or fallback beeps)
        play_sound("cancel.mp3", 500, 300)
        print("❌ Recording CANCELLED. No API call made.")
        update_tray_state("idle")
    else:
        print("ℹ️ Not currently recording.")
# Set up global keyboard listener (Ctrl + Alt + X and Ctrl + Alt + Z)
HOTKEY_STR = "<ctrl>+<alt>+x"
CANCEL_HOTKEY_STR = "<ctrl>+<alt>+z"
print("=========================================")
print("🎙️ ElevenLabs Global Dictation Active")
print(f"Press {HOTKEY_STR} to START recording.")
print(f"Press {HOTKEY_STR} again to STOP and TYPE.")
print(f"Press {CANCEL_HOTKEY_STR} to CANCEL recording (no API charge).")
print("=========================================")

# Start the keyboard hotkeys listener in a background thread
hotkeys = keyboard.GlobalHotKeys({
        HOTKEY_STR: on_hotkey,
        CANCEL_HOTKEY_STR: cancel_recording
}, suppress=False)
hotkeys.start()
# Keep the main thread alive to listen for hotkeys
hotkeys.join()

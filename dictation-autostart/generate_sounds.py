import os
import requests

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
API_URL = "https://api.elevenlabs.io/v1/sound-generation"

# Define the custom sound effects we want ElevenLabs to design
SOUND_EFFECTS = {
    "start.mp3": {
        "text": "soft, low-volume, high-pitched gentle digital chirp chime, extremely short, high quality",
        "duration_seconds": 0.8,
        "prompt_influence": 0.8
    },
    "stop.mp3": {
        "text": "soft, low-volume, double digital click, brief mute notification sound",
        "duration_seconds": 0.5,
        "prompt_influence": 0.8
    },
    "success.mp3": {
        "text": "pleasant, gentle rising sci-fi digital melody, success chime, extremely short, elegant",
        "duration_seconds": 1.2,
        "prompt_influence": 0.8
    },
    "cancel.mp3": {
        "text": "gentle, low-pitched descending double digital tone, cancel action indicator, brief",
        "duration_seconds": 0.8,
        "prompt_influence": 0.8
    }
}

def generate_sounds():
    print("=========================================")
    print("[ElevenLabs Custom Sound Effects Generator]")
    print("Designing your personalized workspace sounds...")
    print("=========================================\n")
    
    headers = {
        "xi-api-key": ELEVENLABS_API_KEY,
        "Content-Type": "application/json"
    }
    
    folder = os.path.dirname(os.path.abspath(__file__))
    
    for filename, config in SOUND_EFFECTS.items():
        filepath = os.path.join(folder, filename)
        
        # Skip if already exists to save your API credits
        if os.path.exists(filepath):
            print(f"[OK] {filename} already exists. Skipping.")
            continue
            
        print(f"[Design] Designing {filename}...")
        print(f"   Prompt: \"{config['text']}\"")
        
        payload = {
            "text": config["text"],
            "duration_seconds": config["duration_seconds"],
            "prompt_influence": config["prompt_influence"]
        }
        
        try:
            response = requests.post(API_URL, headers=headers, json=payload)
            
            if response.status_code != 200:
                print(f"[ERROR] Failed to generate {filename}: {response.status_code} - {response.text}")
                continue
                
            # Save the binary MP3 content
            with open(filepath, "wb") as f:
                f.write(response.content)
            print(f"[SUCCESS] Saved to {filepath}\n")
            
        except Exception as e:
            print(f"[ERROR] Error generating {filename}: {e}\n")
            
    print("=========================================")
    print("[Sound effects generation complete!]")
    print("=========================================")

if __name__ == "__main__":
    generate_sounds()

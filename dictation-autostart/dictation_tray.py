import os
import sys
import time
import threading
from PIL import Image, ImageDraw
import pystray

STATE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".state.txt")

tray_icon = None

def create_circle_image(color_name):
	try:
		image = Image.new('RGBA', (64, 64), (0, 0, 0, 0))
		dc = ImageDraw.Draw(image)
		color_map = {
			"green": (46, 204, 113, 255),
			"red": (231, 76, 60, 255),
			"blue": (52, 152, 219, 255),
			"grey": (149, 165, 166, 255)
		}
		fill_color = color_map.get(color_name, (149, 165, 166, 255))
		dc.ellipse((4, 4, 60, 60), fill=fill_color, outline=(255, 255, 255, 255), width=4)
		return image
	except Exception:
		return None

def poll_state():
	global tray_icon
	last_state = None
	while True:
		try:
			if not os.path.exists(STATE_FILE):
				if tray_icon:
					tray_icon.stop()
				os._exit(0)
				
			with open(STATE_FILE, "r") as f:
				state = f.read().strip()
				
			if state == "quit":
				if tray_icon:
					tray_icon.stop()
				os._exit(0)
				
			if state != last_state:
				last_state = state
				if tray_icon:
					if state == "idle":
						tray_icon.icon = create_circle_image("green")
						tray_icon.title = "ElevenLabs Dictation (Idle)"
					elif state == "recording":
						tray_icon.icon = create_circle_image("red")
						tray_icon.title = "ElevenLabs Dictation (Recording...)"
					elif state == "processing":
						tray_icon.icon = create_circle_image("blue")
						tray_icon.title = "ElevenLabs Dictation (Processing...)"
		except Exception:
			pass
		time.sleep(0.1)

def main():
	global tray_icon
	img = create_circle_image("green")
	if not img:
		sys.exit(1)
		
	tray_icon = pystray.Icon("Dictation", img, "ElevenLabs Dictation (Idle)")
	
	def on_quit(icon, item):
		icon.stop()
		try:
			if os.path.exists(STATE_FILE):
				os.remove(STATE_FILE)
		except:
			pass
		os._exit(0)
		
	tray_icon.menu = pystray.Menu(pystray.MenuItem("Quit", on_quit))
	
	t = threading.Thread(target=poll_state, daemon=True)
	t.start()
	
	tray_icon.run()

if __name__ == "__main__":
	main()

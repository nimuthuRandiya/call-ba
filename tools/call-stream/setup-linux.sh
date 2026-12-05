#!/bin/sh
# Creates a virtual camera (/dev/video10) and virtual microphone (wa_virtual_mic) on Linux.
# Needs: ffmpeg, v4l2loopback-dkms, pulseaudio or pipewire-pulse. Run with sudo for modprobe.
set -e

sudo modprobe v4l2loopback devices=1 video_nr=10 card_label="WA Virtual Cam" exclusive_caps=1

pactl load-module module-null-sink sink_name=wa_virtual_mic sink_properties=device.description=WA_Virtual_Mic
pactl load-module module-remap-source master=wa_virtual_mic.monitor source_name=wa_virtual_mic_src source_properties=device.description=WA_Virtual_Mic_Source

echo "Done. In WhatsApp (desktop or emulator) choose camera 'WA Virtual Cam' and microphone 'WA_Virtual_Mic_Source'."

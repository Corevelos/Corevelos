#!/usr/bin/env bash
set -euo pipefail

export HOME=/home/user
export USER=user
export XDG_RUNTIME_DIR=/run/user/1000
export PULSE_RUNTIME_PATH=/run/user/1000/pulse
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus

mkdir -p "${PULSE_RUNTIME_PATH}"
FIFO="/run/user/1000/corevelos-mic.fifo"
# module-pipe-source calls mkfifo() itself and fails if the FIFO already exists.
rm -f "${FIFO}"

# Wait briefly for session D-Bus
for _ in $(seq 1 20); do
  [ -S /run/user/1000/bus ] && break
  sleep 0.2
done

# Configure virtual microphone and virtual speaker once PulseAudio socket is ready.
(
  for _ in $(seq 1 40); do
    if pactl info >/dev/null 2>&1; then
      # Virtual speaker sink so desktop apps have a valid audio output device
      pactl load-module module-null-sink \
        sink_name=corevelos_speaker \
        sink_properties='device.description="Corevelos_Desktop_Audio"' >/dev/null 2>&1 || true
      pactl set-default-sink corevelos_speaker >/dev/null 2>&1 || true

      # Virtual pipe source backed by /run/user/1000/corevelos-mic.fifo (16 kHz mono s16le)
      rm -f "${FIFO}"
      pactl load-module module-pipe-source \
        source_name=corevelos_pipe_mic \
        file="${FIFO}" \
        format=s16le \
        rate=16000 \
        channels=1 \
        source_properties='device.description="Corevelos_Pipe_Mic"' >/dev/null 2>&1 || true
      chmod 0660 "${FIFO}" 2>/dev/null || true

      # Remap source so Chromium/Electron getUserMedia exposes it as a standard hardware-like microphone
      pactl load-module module-remap-source \
        master=corevelos_pipe_mic \
        source_name=corevelos_browser_mic \
        source_properties='device.description="Corevelos_Browser_Microphone"' >/dev/null 2>&1 || true

      pactl set-default-source corevelos_browser_mic >/dev/null 2>&1 || true
      pactl set-source-mute corevelos_browser_mic 0 >/dev/null 2>&1 || true
      pactl set-source-volume corevelos_browser_mic 100% >/dev/null 2>&1 || true
      break
    fi
    sleep 0.25
  done
) &

exec /usr/bin/pulseaudio \
  --daemonize=no \
  --exit-idle-time=-1 \
  --disallow-exit \
  --disallow-module-loading=no \
  --disable-shm=yes \
  --log-target=stderr \
  --log-level=warning

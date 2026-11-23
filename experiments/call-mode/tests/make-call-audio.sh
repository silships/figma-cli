#!/bin/zsh
# Builds a fake call recording from text-to-speech: one line per sentence,
# "voice|sentence|pause", the pause (seconds) after the line is optional. Output: 16 kHz mono WAV.
# Usage: make-call-audio.sh <script.txt> <out.wav> [pause seconds]
set -e
in=$1; out=$2; pause=${3:-4}
tmp=$(mktemp -d)
i=0
: > $tmp/list.txt
while IFS='|' read -r voice text gap; do
  [[ -z "$text" ]] && continue
  i=$((i+1))
  say -v "$voice" -o $tmp/s$i.aiff "$text"
  ffmpeg -loglevel error -i $tmp/s$i.aiff -ar 16000 -ac 1 $tmp/s$i.wav
  echo "file '$tmp/s$i.wav'" >> $tmp/list.txt
  ffmpeg -loglevel error -y -f lavfi -i anullsrc=r=16000:cl=mono -t ${gap:-$pause} -c:a pcm_s16le $tmp/g$i.wav
  echo "file '$tmp/g$i.wav'" >> $tmp/list.txt
done < $in
ffmpeg -loglevel error -y -f concat -safe 0 -i $tmp/list.txt -c copy $out
rm -rf $tmp
echo "$out: $i sentences"

#!/bin/sh
# Read the Action Editor's models once after the first boot, so the first use is fast.
#
# A new EC2 instance fetches each block of its disk from the AMI's snapshot the
# first time it is read. One reader gets about 20 MB/s; many large reads in
# flight get far more. So the AI Director's model (the 9B on a machine with an
# NVIDIA card, else the 4B) is read first as 16 parallel streams at normal
# priority, then the 4B (the 9B's fallback), then everything else at low priority.
R=/opt/ae-editor/resources

# Read one file as 16 parallel streams of 16 MiB blocks.
par() {
	f=$1
	n=16
	per=$(( ($(stat -c %s "$f") / 16777216 + n) / n ))
	i=0
	while [ $i -lt $n ]; do
		dd if="$f" of=/dev/null bs=16M skip=$((i * per)) count=$per status=none &
		i=$((i + 1))
	done
	wait
}

# Let the editor start first: the parallel reads below take the disk's whole
# fetch rate, and the login page took 6 minutes to come up beside them.
i=0
while [ $i -lt 150 ] && ! curl -sk -m 2 -o /dev/null https://127.0.0.1/__ae/login; do
	sleep 2
	i=$((i + 1))
done

first="Qwen3.5-4B"
grep -qs 0x10de /sys/bus/pci/devices/*/vendor && first="Qwen3.5-9B"
for f in $(find $R/models -name "$first*.gguf") $(find $R/models -name "Qwen3.5-4B*.gguf"); do
	par "$f"
done
find $R/models $R/bin -type f -size +1M -print0 | xargs -0 -r -P 4 -n 8 ionice -c3 nice -n 10 cat > /dev/null
touch /var/lib/ae-warm.done

# Action Editor on AWS

This AMI is Action Editor, the video editor, running on your own EC2 instance.
It is the same editor as the desktop app's offline copy, served from the
instance over HTTPS. Projects and their media are kept on the instance's disk.
Captions (whisper.cpp), the language model (llama.cpp) and conversions and
exports (FFmpeg) run on the instance. You pay AWS by the hour. Nothing needs
actioneditor.com.

## Launch

- **Instance type:** m7i.xlarge (4 cores, 16 GB) or larger. The editor picks its
  models from the machine: with 4 cores and 8 GB (c7i.xlarge) it uses the base
  captions model and a 1.7B language model; with 16 GB (m7i.xlarge, c7i.2xlarge)
  a 4B model; a GPU instance (g4dn.xlarge) runs the language model on the card,
  and g4dn.2xlarge (8 cores, 32 GB) also gets the larger captions model. Burstable
  t3 instances run the editor but slow down during long exports.
- **Security group:** allow TCP 443 from the addresses that will use the editor.
  TCP 80 from anywhere only if you want the trusted certificate (below). SSH
  (TCP 22) is optional.

## First sign-in

1. Open `https://<public IP of the instance>/`. The instance makes a
   self-signed certificate on first start, so the browser warns once.
2. Sign in with the instance's **instance ID** (in the EC2 console's list of
   instances, it starts with `i-`). It works only until you set your own
   password. Or use the random first password: select the instance, then
   Actions → Monitor and troubleshoot → Get system log, the line
   `Action Editor first password`.
3. Choose your own password. The first one stops working.

`/__ae/settings` is this machine's page: password, certificate, connections.

## Trusted certificate

Allow TCP 80 from `0.0.0.0/0`, open `/__ae/settings` and click **Get a trusted
certificate**. The instance asks Let's Encrypt for a six-day certificate for
its public IP and renews it by itself; by clicking you accept the
[Let's Encrypt Subscriber Agreement](https://letsencrypt.org/repository/). Port
80 answers only Let's Encrypt's check. Use an Elastic IP so the address stays
the same.

## Images and video on your own AI machine

Rent the AI Generation Machine as well, get a trusted certificate on it and
create an MCP key under **Direct access** on its panel. In this editor, open
Settings → **My GPU** and paste the AI machine's address and the key. Jobs go
from the editor straight to that machine.

## Where it reaches out

Only when you ask it to:

- Let's Encrypt, when you click the certificate button, and every few days to renew.
- Cisco's OpenH264 (H.264 video), downloaded once from Cisco on first use, as
  the desktop app does on Linux.
- A feed, web page or file address you add as a source.
- Fonts and model files the instance does not hold come from Google Fonts and
  Hugging Face.
- Your Action Editor account, HighLevel or S3, if you connect them.

## Back up

Projects are in `/var/lib/ae-editor/projects`. An EBS snapshot keeps them.

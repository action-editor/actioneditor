# AI Generation Machine on AWS

This AMI is Content Rewards AI's image and video generation stack. It is the same
ComfyUI workflows and job code the app runs on its own GPUs, with a web panel
and an MCP / REST endpoint, all on your own EC2 instance. You pay AWS by the
hour. Nothing on the instance signs in to, or sends your work to, Content
Rewards AI.

## Launch

- **Instance type:** g6.2xlarge (NVIDIA L4 24 GB, 32 GB RAM), g6.4xlarge (L4,
  64 GB RAM), or g6e.xlarge, g6e.2xlarge or g6e.4xlarge (NVIDIA L40S 48 GB, 32 to
  128 GB RAM). Output is the same on all of them. More RAM keeps more models
  loaded, so switching between image and video jobs is faster and long video clips
  don't run out of memory; the L40S generates faster. Tested on g6.2xlarge: a
  second image in under 2 minutes. For heavy video work pick g6e.2xlarge.
- **Disk:** keep the AMI's root volume size or larger. The models are on it.
- **Security group:** allow TCP 443 from the addresses that will use the panel.
  SSH (TCP 22) is optional. TCP 80 from anywhere only if you want the trusted
  certificate (see below).

## First sign-in

1. Open `https://<public IP of the instance>/`. The panel makes a self-signed
   certificate on first start, so the browser warns once; continue to the site.
   To use your own certificate, put it on the instance and set
   `EC_TLS_KEY` and `EC_TLS_CERT` (paths inside `/var/lib/ec-panel`) in
   `/etc/systemd/system/ec-panel.service` with `-e`.
2. Sign in with the instance's **instance ID** (in the EC2 console's list of
   instances, it starts with `i-`). It works only until you set your own
   password. Or use the random first password: select the instance, then
   Actions → Monitor and troubleshoot → Get system log, the line
   `AI Generation Machine first password`.
3. The panel then asks for a new password before anything else; the first one
   stops working. Change it again any time under **Password**.

The panel starts its models in the background. The status pills at the top
turn green as each one is ready.

## What runs here

| Job | What it does |
| --- | --- |
| Text to Image / Edit Image | Qwen-Image and FLUX.2 [klein] 4B through the app's still job: face match, nudity check, required text, transparent cutout |
| Image to Video / Scene / Talking still | Wan 2.2 14B (I2V, T2V, S2V) through the app's scene job, with Kokoro or Chatterbox narration; a speaking scene is lip-synced by Wan 2.2 S2V in the same pass |
| Street Interview | The app's interview job: two people, a place, and lines of dialog |
| Narration | Kokoro (54 voices) or Chatterbox voice cloning from a short recording; a script in another language is translated for the voice first (English, Spanish, French, Italian, Portuguese, Hindi, Japanese, Chinese) |
| Upscale | Real-ESRGAN on a photo or a video |
| Product mesh | TRELLIS: a product photo becomes a textured GLB |
| Transparent Background, Compare | Cutout; AuraFace face match against a reference |

**Direct access:** create a key under Direct access to call the machine from
ChatGPT (MCP, the key is in the URL) or from Zapier / Make
(`POST /api/v1/jobs` with `Authorization: Bearer lg_…`).

## Your data

Everything the panel keeps is in `/var/lib/ec-panel` on the instance: the
password, sessions, API keys, uploads, job files and the TLS pair. **Reset
private data** on the panel clears it and makes a new password.

The panel and models run in the `ec-panel` Docker container
(`systemctl status ec-panel`, `journalctl -u ec-panel`). The model weights are
in `/var/lib/ec-models` on the instance's disk, mounted into the container;
don't delete that folder. A new instance reads its disk from the AMI on first
use, so on the Standard edition the first jobs after launch are slow: in our
test on g6.2xlarge the first image was ready about 65 minutes after launch (the
second took under 2 minutes). `ec-warm` reads the models in the background after
boot, and jobs run at full speed once it finishes (`systemctl status ec-warm`).
The Fast Start edition (below) avoids this wait. The instance needs no outbound internet to generate,
and the panel page loads nothing from outside the instance.

Optional: if you already use Action Editor (any plan, Free included), paste an API key
from your account (Settings → API keys) under "Already use Action Editor?" on the panel.
This machine then runs that account's image and video jobs; it reaches out to the
Action Editor app over HTTPS to collect them. Reset private data unlinks the account.

Optional: to send jobs from the Action Editor page in your browser straight to this
machine (no Action Editor account needed), use **Use from Action Editor** on the panel:

1. Allow TCP 80 from `0.0.0.0/0` in the security group, then click **Get a trusted
   certificate**. The panel asks Let's Encrypt for a six-day certificate for the
   instance's public IP and renews it by itself; by clicking you accept the
   [Let's Encrypt Subscriber Agreement](https://letsencrypt.org/repository/). Port 80
   answers only Let's Encrypt's check. Use an Elastic IP so the address stays the same.
2. Create an MCP key under **Direct access**.
3. In Action Editor, open Settings → My GPU machine and paste `https://<public IP>` and the key.

Only the Action Editor sites can call the machine from a page (CORS), and every call
still needs the key.

## Fast Start edition: models download on first boot

The **Fast Start** listing ships without the model weights, so the image (and the
disk you pay for) is smaller and the first job starts in minutes instead of about
an hour. On the first boot, `ec-models` downloads the weights (about 134 GB) from
Content Rewards AI's Amazon S3 bucket in your instance's Region:

- **This product requires an internet connection (or an S3 gateway endpoint and a
  route to our model service) on its first boot.** The following are downloaded on
  deployment: the ComfyUI model weights listed in `/opt/ec-panel/models-manifest.json`
  (Qwen-Image, FLUX.2 Klein 4B, Wan 2.2 14B image-to-video, text-to-video and
  speech-to-video, TRELLIS, Chatterbox, MediaPipe's person segmenter), each checked against its SHA-256.
- To get its download links, the instance sends its **EC2 instance identity
  document** (instance ID, account ID, Region, AMI and Marketplace product code,
  signed by AWS) to our link service. Nothing else about you or your work is sent.
  The links are short-lived S3 presigned URLs; the download costs you nothing.
- Each job waits only for its own models: a text-to-image job starts as soon as its
  ~30 GB are in. While a job runs, the rest of the download pauses (for up to 15
  minutes per job) so the job's model loads get the disk, and resumes when it ends.
  The panel shows the progress. In our test on g6.2xlarge, a first image requested
  a minute after launch was ready about 6 minutes after launch.
- **Disk:** the image's 200 GB gp3 root volume is set to 1000 MB/s and 8000 IOPS
  (gp3's base is 125 MB/s and 3000 IOPS). Every model fits. We recommend keeping
  it there:
  - **Faster download:** all ~134 GB arrive in about 8 minutes (about 25 at the
    base speed), and a text-to-image job can start after about 2.
  - **Faster model switching:** the models are larger than the instance's memory,
    so each switch to a model that isn't loaded (text-to-image to image-to-video,
    say) reads it from the disk again. A 20 GB model loaded in about 35 seconds on
    g6.2xlarge (whose own link to EBS tops out near 640 MB/s); at 125 MB/s it takes
    nearly 3 minutes. Generation speed, once a
    model is loaded, depends only on the GPU.
  - **Cost:** the extra throughput and IOPS add about $0.08 an hour to your EBS
    bill (us-east-1 prices).

  To lower it, once the download is done (the panel shows the models as ready),
  run this from a machine with the AWS CLI, using the instance's root volume ID
  (EC2 console → the instance → Storage):

  ```
  aws ec2 modify-volume --volume-id <vol-…> --throughput 125 --iops 3000
  ```

  It takes effect within minutes, with no restart; AWS allows one change to a
  volume every 6 hours. You can also pick lower values in the launch wizard
  (Configure storage → Advanced), at the cost of a slower download. With a
  smaller disk the panel says how much space the download needs.
- Once downloaded, the instance needs no outbound internet to generate.

Status: `systemctl status ec-models`, or `/var/lib/ec-models/.status.json`.

Building the image: create it with the root volume's speed set, because a gp3 disk's
throughput and IOPS are stored in the AMI's block device mapping (the snapshot warm-up
rate isn't):

```
aws ec2 create-image --instance-id <fast builder> --name ec-panel-fast-<date> \
  --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":200,"VolumeType":"gp3","Iops":8000,"Throughput":1000,"DeleteOnTermination":true}}]'
```
The **Standard** listing (other Regions) carries every weight in the image and
downloads nothing.

## Models and licences

Every model weight on this image is published under a licence that allows
commercial use. Those licences cover the weights; some of the models were
trained on public datasets whose own terms vary. The list, with sources, is in
`/opt/ec/models-manifest.json` inside the container. Full licence texts are
in `/opt/ec-panel/licenses/`.

| Model | Licence |
| --- | --- |
| Wan 2.2 (I2V / T2V / S2V 14B, VAE, UMT5), lightx2v distill LoRAs | Apache-2.0 |
| Qwen-Image, Qwen2.5-VL 7B text encoder | Apache-2.0 |
| FLUX.2 [klein] 4B, FLUX.2 VAE, Qwen3 4B text encoder | Apache-2.0 |
| TRELLIS image-large | MIT |
| DINOv2 ViT-L/14, MediaPipe multiclass selfie segmenter | Apache-2.0 |
| Real-ESRGAN | BSD-3-Clause |
| Kokoro 82M | Apache-2.0 |
| Chatterbox | MIT |
| YuNet, CLIP ViT-B/32 | MIT |
| AuraFace | Apache-2.0 |
| Marqo NSFW 384 (ICIJ ONNX) | Apache-2.0 |
| Ambient sound beds | CC0 / public domain |
| Translation: Helsinki-NLP opus-mt (13 pairs, Xenova ONNX) | CC-BY-4.0 (Jörg Tiedemann and Santhosh Thottingal, OPUS-MT) |
| Translation: M2M100 418M (Xenova ONNX) | MIT |

Translation runs on the CPU through transformers.js (Apache-2.0) and ONNX
Runtime (MIT), with the same models, routes and sentence-by-sentence handling
as the app's in-browser translation.

Software: ComfyUI and ComfyUI-VideoHelperSuite are GPL-3.0, used unmodified
(source: github.com/comfyanonymous/ComfyUI,
github.com/Kosinkadink/ComfyUI-VideoHelperSuite). FFmpeg is an LGPL build.

## Support

support@actioneditor.com

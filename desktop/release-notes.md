The whole editor on your own computer. It opens with no account, works with no network, and runs its AI on your machine: captions, the language model and voices. Signed in and online, the same window shows your account on actioneditor.com.

## Download

| Your computer | File |
|---|---|
| Mac with Apple silicon (M1 or later) | `Action.Editor-{{version}}-arm64.dmg` |
| Mac with an Intel chip | `Action.Editor-{{version}}.dmg` |
| Windows (64-bit) | `Action.Editor.Setup.{{version}}.exe` |
| Linux (x86-64) | `Action.Editor-{{version}}.AppImage` |
| Debian or Ubuntu (x86-64) | `action-editor-desktop_{{version}}_amd64.deb` |

The two `-mac.zip` files are the same Mac apps without a disk image. Each download is about 900 MB, because the AI models and the programs that run them are inside.

## First launch

The installers are not signed yet, so each system asks before it opens the app.

- **macOS**: open the `.dmg` and drag Action Editor to Applications. Right-click the app and choose **Open** the first time. If macOS still refuses, run this in Terminal and open the app again:
  ```
  xattr -dr com.apple.quarantine "/Applications/Action Editor.app"
  ```
- **Windows**: run the installer. On the "Windows protected your PC" notice, choose **More info**, then **Run anyway**.
- **Linux**: for the AppImage, run `chmod +x Action.Editor-{{version}}.AppImage`, then start it. For the `.deb`, run `sudo apt install ./action-editor-desktop_{{version}}_amd64.deb`.

The app does not update itself yet. To update, download the newer installer from the [releases page](https://github.com/action-editor/actioneditor/releases).

## What is inside

- The editor and the files it needs, so it runs with no network: fonts, a voice model and two captions models.
- `llama-server` (llama.cpp) for the language model, `whisper-cli` (whisper.cpp) for captions with word times, and an LGPL build of FFmpeg for audio and video conversion. FFmpeg's source is in every installer.
- Where the system has no H.264 encoder (Linux, Windows "N"), the app downloads the OpenH264 Video Codec provided by Cisco Systems, Inc. **Help → H.264 Video** turns it off and on.
- **Help → Open Source Licenses** lists every licence.

Built from {{sha}}. The source, and how to build the app yourself, are in [`desktop/`](https://github.com/action-editor/actioneditor/tree/main/desktop).

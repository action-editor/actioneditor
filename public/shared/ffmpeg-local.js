/**
 * Local FFmpeg WASM wrapper.
 * Lazy-loads @ffmpeg/ffmpeg UMD + @ffmpeg/core WASM from lib/ffmpeg/
 * and exposes window.FFmpegLocal for in-browser WebM-to-MP4 conversion.
 */
(function (global) {
  'use strict';

  var ffmpegInstance = null;
  var loading = null;

  /** Where the core is when that is not this page's own address ('' = it is). */
  function assetOrigin() {
    var o = global.__AE_ASSET_ORIGIN__;
    return typeof o === 'string' && o ? o : '';
  }

  /**
   * importScripts() of the core from another origin needs that origin to
   * serve the file for every site. A fetch only needs it to allow the
   * fetch, so the core is fetched here and given to the worker as a blob.
   */
  var _coreBlobUrl = null;
  function prepareCore() {
    if (!assetOrigin() || _coreBlobUrl) return Promise.resolve();
    var url = assetOrigin() + '/lib/ffmpeg/ffmpeg-core.js';
    return fetch(url)
      .then(function (resp) {
        if (!resp.ok) throw new Error('Failed to fetch ffmpeg-core.js (' + resp.status + ') from ' + url);
        return resp.text();
      })
      .then(function (text) {
        _coreBlobUrl = URL.createObjectURL(new Blob([text], { type: 'application/javascript' }));
      });
  }

  function coreURL() {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
      return chrome.runtime.getURL('lib/ffmpeg/ffmpeg-core.js');
    }
    if (_coreBlobUrl) return _coreBlobUrl;
    if (typeof location !== 'undefined' && location.origin) {
      return location.origin + '/lib/ffmpeg/ffmpeg-core.js';
    }
    return '/lib/ffmpeg/ffmpeg-core.js';
  }
  function wasmURL() {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
      return chrome.runtime.getURL('lib/ffmpeg/ffmpeg-core.wasm');
    }
    if (assetOrigin()) return assetOrigin() + '/lib/ffmpeg/ffmpeg-core.wasm';
    if (typeof location !== 'undefined' && location.origin) {
      return location.origin + '/lib/ffmpeg/ffmpeg-core.wasm';
    }
    return '/lib/ffmpeg/ffmpeg-core.wasm';
  }

  function workerChunkURL() {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
        return chrome.runtime.getURL('lib/ffmpeg/814.ffmpeg.js');
      }
      if (typeof location !== 'undefined' && location.origin) {
        return location.origin + '/lib/ffmpeg/814.ffmpeg.js';
      }
      return '/lib/ffmpeg/814.ffmpeg.js';
    }
  
    /**
     * Pre-fetch the FFmpeg worker chunk and return a Blob URL.
     *
     * Under Cross-Origin-Embedder-Policy: credentialless (required for
     * SharedArrayBuffer / crossOriginIsolated), Chrome blocks direct Worker
     * script loading with a silent, sparse error event (all fields undefined).
     * Loading the script ourselves and creating a blob: URL side-steps COEP
     * entirely because blob: URLs are same-origin by definition.
     *
     * All URLs used inside the worker (coreURL, wasmURL for importScripts /
     * fetch) are absolute, so changing the Worker's base URL to blob: has no
     * effect on them.
     */
    var _workerBlobUrlCache = null;
    function fetchWorkerBlobUrl() {
      if (_workerBlobUrlCache) return Promise.resolve(_workerBlobUrlCache);
      var url = workerChunkURL();
      try { console.log('[FFmpegLocal] fetching worker chunk for Blob URL', url); } catch (_) {}
      return fetch(url, { credentials: 'same-origin' })
        .then(function (resp) {
          if (!resp.ok) throw new Error('Failed to fetch FFmpeg worker chunk (' + resp.status + ')');
          return resp.text();
        })
        .then(function (text) {
          var blob = new Blob([text], { type: 'application/javascript' });
          _workerBlobUrlCache = URL.createObjectURL(blob);
          try { console.log('[FFmpegLocal] worker Blob URL created'); } catch (_) {}
          return _workerBlobUrlCache;
        });
    }
  
    function ensureLoaded(report) {
      try { console.log('[FFmpegLocal] ensureLoaded called', { hasInstance: !!ffmpegInstance, loaded: ffmpegInstance && ffmpegInstance.loaded }); } catch (_) {}
    if (ffmpegInstance && ffmpegInstance.loaded) return Promise.resolve(ffmpegInstance);
    if (loading) return loading;

    loading = fetchWorkerBlobUrl().then(function (blobUrl) {
      return prepareCore().then(function () { return blobUrl; });
    }).then(function (blobUrl) {
      var FFmpegClass = global.FFmpegWASM && global.FFmpegWASM.FFmpeg;
      if (!FFmpegClass) {
        throw new Error('FFmpegWASM.FFmpeg not found – is lib/ffmpeg/ffmpeg.js loaded?');
      }
      ffmpegInstance = new FFmpegClass();

      /**
       * ffmpeg.wasm progress payloads are supposed to use progress in [0, 1]; some ffmpeg-core
       * builds emit signed or time-like values. Never multiply bogus numbers by 100 for UI.
       */
      function ffmpegProgressToPercent(ev) {
        if (!ev || typeof ev !== 'object') return null;
        var r = ev.progress;
        if (typeof r !== 'number' || !isFinite(r)) {
          r = ev.ratio;
        }
        if (typeof r !== 'number' || !isFinite(r)) return null;
        if (r >= 0 && r <= 1) return Math.max(0, Math.min(100, Math.round(r * 100)));
        if (r > 1 && r <= 100) return Math.round(r);
        return null;
      }

      ffmpegInstance.on('progress', function (ev) {
        if (typeof report === 'function') {
          var pct = ffmpegProgressToPercent(ev);
          if (pct != null) {
            report('Converting... ' + pct + '%');
          } else {
            report('Converting...');
          }
        }
      });

      try { console.log('[FFmpegLocal] calling FFmpeg.load()', { coreURL: coreURL(), wasmURL: wasmURL(), workerBlobUrl: blobUrl }); } catch (_) {}
      ffmpegInstance.on('log', function (ev) { try { console.log('[FFmpeg core]', ev && ev.type, ev && ev.message); } catch (_) {} });

      // Monkey-patch Worker to use Blob URL — bypasses COEP restrictions
      var __origWorker = global.Worker;
      var __workerErrorReject = null;
      var __wrappedWorker = function (url, opts) {
        try { console.log('[FFmpegLocal] new Worker (intercepted)', { originalUrl: String(url), blobUrl: blobUrl, opts: opts }); } catch (_) {}
        var w = new __origWorker(blobUrl, opts);
        try {
          w.addEventListener('error', function (e) {
            var detail = { message: e && e.message, filename: e && e.filename, lineno: e && e.lineno, colno: e && e.colno, error: e && e.error };
            try { console.error('[FFmpeg worker] error event', detail); } catch (_) {}
            if (typeof __workerErrorReject === 'function') {
              __workerErrorReject(new Error('FFmpeg worker error: ' + (detail.message || detail.filename || 'unknown')));
              __workerErrorReject = null;
            }
          });
          w.addEventListener('messageerror', function (e) {
            try { console.error('[FFmpeg worker] messageerror event', e); } catch (_) {}
          });
        } catch (_) {}
        return w;
      };
      __wrappedWorker.prototype = __origWorker.prototype;
      try { global.Worker = __wrappedWorker; } catch (_) {}
      var __restoreWorker = function () { try { global.Worker = __origWorker; } catch (_) {} };

      var workerErrorPromise = new Promise(function (_resolve, reject) {
        __workerErrorReject = reject;
      });
      var safetyTimeout = new Promise(function (_resolve, reject) {
        setTimeout(function () {
          reject(new Error('FFmpeg load() did not resolve within 60s — worker likely hung.'));
        }, 60000);
      });

      return Promise.race([
        ffmpegInstance.load({
          coreURL: coreURL(),
          wasmURL: wasmURL(),
        }),
        workerErrorPromise,
        safetyTimeout,
      ]).then(function () {
        __restoreWorker();
        __workerErrorReject = null;
        try { console.log('[FFmpegLocal] FFmpeg.load() resolved'); } catch (_) {}
        return ffmpegInstance;
      });
    });

    loading.catch(function (err) {
      try { console.error('[FFmpegLocal] FFmpeg.load() rejected', err); } catch (_) {}
      try { if (ffmpegInstance && typeof ffmpegInstance.terminate === 'function') ffmpegInstance.terminate(); } catch (_) {}
      ffmpegInstance = null;
      loading = null;
    });

    return loading;
  }

  /**
   * Convert a video/audio Blob to MP4 locally via FFmpeg WASM.
   * @param {Blob} blob - Input media blob (e.g. video/webm).
   * @param {function} [onProgress] - Optional callback receiving status strings.
   * @returns {Promise<{ok:boolean, blob?:Blob, error?:string}>}
   */
  function convertToMp4(blob, onProgress) {
    var report = typeof onProgress === 'function' ? onProgress : function () {};

    report('Loading FFmpeg WASM...');

    return ensureLoaded(report)
      .then(function (ff) {
        return blob.arrayBuffer().then(function (buf) {
          var inputName = 'input.webm';
          var outputName = 'output.mp4';
          report('Writing input file...');
          return ff.writeFile(inputName, new Uint8Array(buf))
            .then(function () {
              report('Converting to MP4...');
              return ff.exec([
                '-i', inputName,
                '-r', '30',
                '-vsync', 'cfr',
                '-c:v', 'libopenh264',
                '-b:v',
                '4M',
                '-pix_fmt', 'yuv420p',
                '-c:a', 'aac',
                '-b:a', '128k',
                '-movflags', '+faststart',
                outputName,
              ]);
            })
            .then(function () {
              report('Reading output...');
              return ff.readFile(outputName);
            })
            .then(function (data) {
              var mp4Blob = new Blob([data], { type: 'video/mp4' });
              ff.deleteFile(inputName).catch(function () {});
              ff.deleteFile(outputName).catch(function () {});
              report('Conversion complete.');
              return { ok: true, blob: mp4Blob };
            });
        });
      })
      .catch(function (err) {
        var msg = err && err.message ? err.message : String(err);
        return { ok: false, error: msg };
      });
  }

  /**
   * Convert a WAV/WebM audio Blob to M4A (MP4 audio) locally.
   */
  function convertToM4a(blob, onProgress) {
    var report = typeof onProgress === 'function' ? onProgress : function () {};

    report('Loading FFmpeg WASM...');

    return ensureLoaded(report)
      .then(function (ff) {
        return blob.arrayBuffer().then(function (buf) {
          var ext = (blob.type || '').indexOf('wav') >= 0 ? 'wav' : 'webm';
          var inputName = 'input.' + ext;
          var outputName = 'output.m4a';
          report('Writing input file...');
          return ff.writeFile(inputName, new Uint8Array(buf))
            .then(function () {
              report('Converting to M4A...');
              return ff.exec([
                '-i', inputName,
                '-vn',
                '-c:a', 'aac',
                '-b:a', '192k',
                outputName,
              ]);
            })
            .then(function () {
              report('Reading output...');
              return ff.readFile(outputName);
            })
            .then(function (data) {
              var m4aBlob = new Blob([data], { type: 'audio/mp4' });
              ff.deleteFile(inputName).catch(function () {});
              ff.deleteFile(outputName).catch(function () {});
              report('Conversion complete.');
              return { ok: true, blob: m4aBlob };
            });
        });
      })
      .catch(function (err) {
        var msg = err && err.message ? err.message : String(err);
        return { ok: false, error: msg };
      });
  }

  /**
   * Best-effort duration in seconds from media blob (parses ffmpeg -i log line).
   * @returns {Promise<number>} 0 if unknown
   */
  function probeDurationSeconds(blob, onProgress) {
    var report = typeof onProgress === 'function' ? onProgress : function () {};
    return ensureLoaded(report)
      .then(function (ff) {
        return blob.arrayBuffer().then(function (buf) {
          var inputName = 'probe_in.webm';
          if ((blob.type || '').indexOf('mp4') >= 0) inputName = 'probe_in.mp4';
          else if ((blob.type || '').indexOf('wav') >= 0) inputName = 'probe_in.wav';
          var duration = 0;
          function onLog(ev) {
            var msg = (ev && ev.message) ? String(ev.message) : '';
            var m = /Duration:\s*(\d{2}):(\d{2}):([\d.]+)/.exec(msg);
            if (m) {
              duration = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
            }
          }
          ff.on('log', onLog);
          return ff.writeFile(inputName, new Uint8Array(buf))
            .then(function () {
              return ff.exec(['-i', inputName]).catch(function () { return null; });
            })
            .then(function () {
              ff.off('log', onLog);
              ff.deleteFile(inputName).catch(function () {});
              return duration;
            });
        });
      })
      .catch(function () {
        return 0;
      });
  }

  /**
   * Extract [startSec, startSec+durationSec) into a new MP4 (video+audio) or M4A (audio-only).
   * @param {Blob} blob
   * @param {number} startSec
   * @param {number} durationSec
   * @param {{ mode?: 'video'|'audio', includeAudio?: boolean, onProgress?: function }} opts
   *   includeAudio: for mode video, false = video-only MP4 (no audio track). Default true.
   */
  function extractSegment(blob, startSec, durationSec, opts) {
    opts = opts || {};
    var mode = opts.mode === 'audio' ? 'audio' : 'video';
    var includeAudio = opts.includeAudio !== false;
    var report = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    var inName = 'ext_in.webm';
    var bt = (blob.type || '').toLowerCase();
    var bn = (typeof blob.name === 'string' ? blob.name : '').toLowerCase();
    if (bt.indexOf('mp4') >= 0 || bt.indexOf('m4a') >= 0 || bt.indexOf('audio/mp4') >= 0) inName = 'ext_in.mp4';
    else if (bt.indexOf('audio/') === 0) inName = 'ext_in.mp4';
    else if (bn.endsWith('.m4a') || bn.endsWith('.mp4')) inName = 'ext_in.mp4';
    var outName = mode === 'audio' ? 'ext_out.m4a' : 'ext_out.mp4';

    var hasDuration = typeof durationSec === 'number' && durationSec > 0;

    function headArgs(beforeInput) {
      var a = beforeInput
        ? ['-ss', String(startSec), '-i', inName]
        : ['-i', inName, '-ss', String(startSec)];
      if (hasDuration) a.push('-t', String(durationSec));
      return a;
    }

    function videoArgs(beforeInput, withAudio, mapVideo) {
      var a = headArgs(beforeInput).slice();
      if (mapVideo && !withAudio) {
        a.push('-map', '0:v:0');
      }
      a.push(
        '-c:v',
        'libopenh264',
        '-b:v',
        '4M',
        '-pix_fmt',
        'yuv420p'
      );
      if (withAudio) {
        a.push('-c:a', 'aac', '-b:a', '128k');
      } else {
        a.push('-an');
      }
      a.push(outName);
      return a;
    }

    function audioArgs(beforeInput) {
      return headArgs(beforeInput).concat([
        '-vn',
        '-c:a', 'aac',
        '-b:a', '128k',
        outName,
      ]);
    }

    return ensureLoaded(report)
      .then(function (ff) {
        return blob.arrayBuffer().then(function (buf) {
          report('Writing segment input...');
          return ff.writeFile(inName, new Uint8Array(buf))
            .then(function () {
              report('Extracting segment...');
              if (mode === 'audio') {
                return ff
                  .exec(audioArgs(true))
                  .catch(function () {
                    return ff.exec(audioArgs(false));
                  });
              }
              if (!includeAudio) {
                return ff
                  .exec(videoArgs(true, false, true))
                  .catch(function () {
                    return ff.exec(videoArgs(true, false, false));
                  })
                  .catch(function () {
                    return ff.exec(videoArgs(false, false, true));
                  })
                  .catch(function () {
                    return ff.exec(videoArgs(false, false, false));
                  });
              }
              return ff
                .exec(videoArgs(true, true, false))
                .catch(function () {
                  return ff.exec(videoArgs(true, false, false));
                })
                .catch(function () {
                  return ff.exec(videoArgs(false, true, false));
                })
                .catch(function () {
                  return ff.exec(videoArgs(false, false, false));
                });
            })
            .then(function () {
              return ff.readFile(outName);
            })
            .then(function (data) {
              var mime = mode === 'audio' ? 'audio/mp4' : 'video/mp4';
              var outBlob = new Blob([data], { type: mime });
              ff.deleteFile(inName).catch(function () {});
              ff.deleteFile(outName).catch(function () {});
              if (outBlob.size === 0) {
                return { ok: false, error: 'ffmpeg produced an empty segment (0 bytes)' };
              }
              report('Segment done.');
              return { ok: true, blob: outBlob, mimeType: mime };
            });
        });
      })
      .catch(function (err) {
        var msg = err && err.message ? err.message : String(err);
        return { ok: false, error: msg };
      });
  }

  /**
   * Strip video container to AAC/M4A audio (for transcription pipelines).
   * @param {Blob} blob - video blob (webm, mp4, mov, etc.)
   * @param {function} [onProgress]
   * @returns {Promise<{ok:boolean, blob?:Blob, error?:string}>}
   */
  function extractAudioFromVideo(blob, onProgress) {
    var report = typeof onProgress === 'function' ? onProgress : function () {};
    return ensureLoaded(report)
      .then(function (ff) {
        return blob.arrayBuffer().then(function (buf) {
          var bt = (blob.type || '').toLowerCase();
          var bn = (typeof blob.name === 'string' ? blob.name : '').toLowerCase();
          var inName = 'in_vid.webm';
          if (bt.indexOf('mp4') >= 0 || bn.endsWith('.mp4') || bn.endsWith('.m4v')) inName = 'in_vid.mp4';
          else if (bt.indexOf('quicktime') >= 0 || bn.endsWith('.mov')) inName = 'in_vid.mov';
          else if (bt.indexOf('matroska') >= 0 || bn.endsWith('.mkv')) inName = 'in_vid.mkv';
          var outName = 'out_aud.m4a';
          report('Extracting audio...');
          return ff
            .writeFile(inName, new Uint8Array(buf))
            .then(function () {
              return ff.exec(['-i', inName, '-vn', '-c:a', 'aac', '-b:a', '128k', outName]);
            })
            .then(function () {
              return ff.readFile(outName);
            })
            .then(function (data) {
              var outBlob = new Blob([data], { type: 'audio/mp4' });
              ff.deleteFile(inName).catch(function () {});
              ff.deleteFile(outName).catch(function () {});
              if (outBlob.size === 0) {
                return { ok: false, error: 'ffmpeg produced no audio (0 bytes)' };
              }
              report('Audio extract done.');
              return { ok: true, blob: outBlob };
            });
        });
      })
      .catch(function (err) {
        var m = err && err.message ? err.message : String(err);
        return { ok: false, error: m };
      });
  }

  var H264_UNAVAILABLE = 'This browser cannot make H.264 (MP4) video. Use Chrome, Edge or Safari, or the desktop app.';
  function convertToMp4WithoutH264() {
    return Promise.resolve({ ok: false, error: H264_UNAVAILABLE });
  }
  function extractSegmentAudioOnly(blob, startSec, durationSec, opts) {
    if (!opts || opts.mode !== 'audio') return Promise.reject(new Error(H264_UNAVAILABLE));
    return extractSegment(blob, startSec, durationSec, opts);
  }

  function splitByStreamCopy(file, opts) {
    opts = opts || {};
    var targetBytes = opts.targetBytes || (400 * 1024 * 1024);
    var overlapSec = opts.overlapSec != null ? opts.overlapSec : 180;
    var report = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    var onPart = typeof opts.onPart === 'function' ? opts.onPart : null;
    // ffmpeg picks the muxer from the output extension, so the caller has to say
    // which container the parts go into. `-c copy` into the wrong one fails, or
    // worse succeeds and emits something unplayable: PCM from a WAV, FLAC and Opus
    // all have no place in MP4. lib/bulk-generate/source-parts.ts#partContainer is
    // where the choice is made, so it stays in step with the part filenames.
    var outExt = typeof opts.outputExt === 'string' && opts.outputExt ? opts.outputExt : '.mp4';
    var outType = typeof opts.outputContentType === 'string' && opts.outputContentType
      ? opts.outputContentType
      : 'video/mp4';
    // A private option of the MP4 family's muxer — passing it to any other one is
    // an error, not something ffmpeg ignores.
    var faststart = outExt === '.mp4' || outExt === '.m4a' || outExt === '.mov';

    if (!file || typeof file.size !== 'number' || !file.size) {
      return Promise.resolve({ ok: false, error: 'splitByStreamCopy requires a File with a size' });
    }
    var size = file.size;
    var srcName = (typeof file.name === 'string' && file.name) ? file.name : 'source.mp4';

    return ensureLoaded(report).then(function (ff) {
      if (typeof ff.mount !== 'function' || typeof ff.createDir !== 'function') {
        throw new Error('FFmpeg build does not support WORKERFS mount (need @ffmpeg/ffmpeg 0.12+)');
      }
      var mountDir = '/split_' + Date.now();
      var inPath = mountDir + '/' + srcName;

      var duration = 0;
      function onProbeLog(ev) {
        var msg = (ev && ev.message) ? String(ev.message) : '';
        var m = /Duration:\s*(\d{2}):(\d{2}):([\d.]+)/.exec(msg);
        if (m) duration = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
      }

      function cleanup() {
        try { ff.unmount(mountDir); } catch (_) {}
        try { ff.deleteDir(mountDir); } catch (_) {}
      }

      report('Mounting source...');
      return ff.createDir(mountDir)
        .then(function () {
          return ff.mount('WORKERFS', { files: [file] }, mountDir);
        })
        .then(function () {
          report('Probing duration...');
          ff.on('log', onProbeLog);
          return ff.exec(['-i', inPath]).catch(function () { return null; });
        })
        .then(function () {
          ff.off('log', onProbeLog);
          if (!duration || !isFinite(duration) || duration <= 0) {
            throw new Error('Could not determine source duration for splitting');
          }
          var numParts = Math.max(1, Math.ceil(size / targetBytes));
          var step = duration / numParts;
          var metas = [];

          var chain = Promise.resolve();
          var _loop = function (k) {
            chain = chain.then(function () {
              var nominalStart = k * step;
              var start = k === 0 ? 0 : Math.max(0, nominalStart - overlapSec);
              var end = Math.min(duration, (k + 1) * step);
              var dur = Math.max(0.1, end - start);
              var outName = 'part_' + k + outExt;
              report('Splitting part ' + (k + 1) + '/' + numParts + '...');
              var args = [
                '-ss', String(start),
                '-i', inPath,
                '-t', String(dur),
                '-map', '0',
                '-c', 'copy',
                '-avoid_negative_ts', 'make_zero',
              ];
              if (faststart) args.push('-movflags', '+faststart');
              args.push(outName);
              return ff.exec(args)
                .then(function () { return ff.readFile(outName); })
                .then(function (data) {
                  var blob = new Blob([data], { type: outType });
                  var meta = {
                    index: k,
                    startSec: start,
                    endSec: end,
                    overlapSec: k === 0 ? 0 : overlapSec,
                    durationSec: dur,
                    bytes: blob.size,
                  };
                  return Promise.resolve(
                    onPart ? onPart(blob, meta, k, numParts) : null
                  ).then(function (res) {
                    if (res && typeof res === 'object') {
                      if (typeof res.fileId === 'string') meta.fileId = res.fileId;
                      if (typeof res.url === 'string') meta.url = res.url;
                    }
                    ff.deleteFile(outName).catch(function () {});
                    metas.push(meta);
                  });
                });
            });
          };
          for (var k = 0; k < numParts; k++) _loop(k);

          return chain.then(function () {
            cleanup();
            report('Split complete (' + metas.length + ' parts).');
            return { ok: true, parts: metas, totalDurationSec: duration };
          }).catch(function (err) {
            cleanup();
            throw err;
          });
        })
        .catch(function (err) {
          cleanup();
          var msg = err && err.message ? err.message : String(err);
          return { ok: false, error: msg };
        });
    }).catch(function (err) {
      var msg = err && err.message ? err.message : String(err);
      return { ok: false, error: msg };
    });
  }

  global.FFmpegLocal = {
    ensureLoaded: ensureLoaded,
    convertToMp4: convertToMp4WithoutH264,
    convertToM4a: convertToM4a,
    probeDurationSeconds: probeDurationSeconds,
    extractSegment: extractSegmentAudioOnly,
    extractAudioFromVideo: extractAudioFromVideo,
    splitByStreamCopy: splitByStreamCopy,
    isLoaded: function () { return !!(ffmpegInstance && ffmpegInstance.loaded); },
  };
})(typeof window !== 'undefined' ? window : self);

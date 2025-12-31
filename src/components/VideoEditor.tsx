'use client';

import { useState, useRef, useEffect } from 'react';
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

type ClipMode = 'insert' | 'replace';

type ClipItem = {
    id: string;
    file: File;
    duration: number;
    time: number;
    mode: ClipMode;
};

type ExecStage = {
    id: string;
    label: string;
    colorClass: string;
    progress: number;
};

export default function VideoEditor() {
    // Keep CPU usage reasonable on laptops while still allowing multi-thread FFmpeg to help.
    const encodeThreads = 2;

    const [loaded, setLoaded] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [videoFile, setVideoFile] = useState<File | null>(null);
    const [audioFile, setAudioFile] = useState<File | null>(null);
    const [volume, setVolume] = useState(100);
    const [outputVideo, setOutputVideo] = useState<string | null>(null);
    const [message, setMessage] = useState('Loading ffmpeg-core (10-20 MB)...');
    const [progress, setProgress] = useState(0);
    const [videoDuration, setVideoDuration] = useState(0);
    const [videoMeta, setVideoMeta] = useState({ width: 0, height: 0 });
    const [clips, setClips] = useState<ClipItem[]>([]);

    const [execStages, setExecStages] = useState<ExecStage[]>([]);
    const activeStageIdRef = useRef<string | null>(null);
    const stageColorIndexRef = useRef(0);

    // Updated Defaults per User Request
    const [removeWatermark, setRemoveWatermark] = useState(true); // Default: Checked
    const [watermarkPosition, setWatermarkPosition] = useState<'TR' | 'TL' | 'BR' | 'BL'>('BR'); // Default: Bottom-Right
    const [watermarkWidth, setWatermarkWidth] = useState(15); // Default: 15%
    const [watermarkHeight, setWatermarkHeight] = useState(15); // Default: 15%
    const [trimStart, setTrimStart] = useState(0);
    const [trimEnd, setTrimEnd] = useState(3); // Default: 3 seconds
    const [paddingX, setPaddingX] = useState(0); // Percentage
    const [paddingY, setPaddingY] = useState(0); // Percentage
    const [aspectRatio, setAspectRatio] = useState<'original' | '9:16' | '16:9'>('original');
    const [overlayImageFile, setOverlayImageFile] = useState<File | null>(null);
    const [overlayMode, setOverlayMode] = useState<'blur' | 'image'>('image'); // Default: Image
    const [introFile, setIntroFile] = useState<File | null>(null);
    const [outroFile, setOutroFile] = useState<File | null>(null);
    const [enableIntro, setEnableIntro] = useState(true);
    const [enableOutro, setEnableOutro] = useState(true);

    const [logs, setLogs] = useState<string[]>([]);
    const ffmpegRef = useRef<FFmpeg | null>(null);

    const load = async () => {
        // Prefer same-origin FFmpeg core assets so COEP/COOP (SharedArrayBuffer) works reliably
        // on Vercel and locally.
        const baseST = '/ffmpeg/core';
        const baseMT = '/ffmpeg/core-mt';

        // Force Single-Threaded mode to prevent OOM/Aborted errors
        const canUseMT = false; // typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
        if (!ffmpegRef.current) {
            ffmpegRef.current = new FFmpeg();
        }
        const ffmpeg = ffmpegRef.current;
        ffmpeg.on('log', ({ message }) => {
            console.log(message);
            setLogs(prev => [...prev.slice(-49), message]); // Keep last 50 logs
        });
        ffmpeg.on('progress', ({ progress }) => {
            const activeId = activeStageIdRef.current;
            const pct = Math.min(100, Math.max(0, progress * 100));
            setProgress(pct);
            if (!activeId) return;
            setExecStages(prev => prev.map(s => (s.id === activeId ? { ...s, progress: pct } : s)));
        });
        try {
            if (canUseMT) {
                setMessage('Loading FFmpeg multi-thread core...');
                await ffmpeg.load({
                    coreURL: await toBlobURL(`${baseMT}/ffmpeg-core.js`, 'text/javascript'),
                    wasmURL: await toBlobURL(`${baseMT}/ffmpeg-core.wasm`, 'application/wasm'),
                    workerURL: await toBlobURL(`${baseMT}/ffmpeg-core.worker.js`, 'text/javascript'),
                });
            } else {
                setMessage('Loading FFmpeg single-thread core...');
                await ffmpeg.load({
                    coreURL: await toBlobURL(`${baseST}/ffmpeg-core.js`, 'text/javascript'),
                    wasmURL: await toBlobURL(`${baseST}/ffmpeg-core.wasm`, 'application/wasm'),
                });
            }
            setLoaded(true);
            setMessage('FFmpeg loaded. Ready to process.');
        } catch (e: any) {
            setMessage(`Failed to load FFmpeg: ${e.message}`);
        }
    };

    useEffect(() => {
        load();
    }, []);

    const getMeta = (file: File): Promise<{ duration: number; width: number; height: number }> => {
        return new Promise((resolve) => {
            const video = document.createElement('video');
            video.preload = 'metadata';
            video.onloadedmetadata = () => {
                window.URL.revokeObjectURL(video.src);
                resolve({
                    duration: video.duration,
                    width: video.videoWidth,
                    height: video.videoHeight
                });
            };
            video.src = URL.createObjectURL(file);
        });
    };

    const handleVideoUpload = async (file: File | null) => {
        setVideoFile(file);
        if (file) {
            const meta = await getMeta(file);
            setVideoDuration(meta.duration);
            setVideoMeta({ width: meta.width, height: meta.height });
            // Reset trim values when new video is loaded, but keep default 3s end trim
            setTrimStart(0);
            setTrimEnd(3);
        }
    };

    const handleClipUpload = async (file: File | null) => {
        if (!file) return;
        const meta = await getMeta(file);
        const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        setClips(prev => ([
            ...prev,
            {
                id,
                file,
                duration: meta.duration,
                time: 0,
                mode: 'insert'
            }
        ]));
    };


    const processVideo = async () => {
        if (!videoFile || !ffmpegRef.current) return;
        setIsLoading(true);
        setLogs([]); // Clear previous logs
        setExecStages([]);
        stageColorIndexRef.current = 0;
        activeStageIdRef.current = null;
        setMessage('Starting processing...');
        const ffmpeg = ffmpegRef.current;

        const stageColors = [
            'bg-blue-600',
            'bg-green-600',
            'bg-purple-600',
            'bg-yellow-500',
            'bg-red-600',
            'bg-teal-600',
        ];

        const beginStage = (label: string) => {
            const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const colorClass = stageColors[stageColorIndexRef.current % stageColors.length];
            stageColorIndexRef.current += 1;
            activeStageIdRef.current = id;
            setExecStages(prev => ([...prev, { id, label, colorClass, progress: 0 }]));
            return id;
        };

        const finishStage = (id: string) => {
            setExecStages(prev => prev.map(s => (s.id === id ? { ...s, progress: 100 } : s)));
        };

        const execWithStage = async (label: string, args: string[]) => {
            const stageId = beginStage(label);
            try {
                await ffmpeg.exec(args);
                finishStage(stageId);
            } finally {
                // Keep the last active stage id so progress maps correctly
            }
        };
        const safeDeleteFile = async (name: string) => {
            try {
                // @ffmpeg/ffmpeg exposes deleteFile in recent versions.
                // If this workspace has an older build, this will no-op via the catch.
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (ffmpeg as any).deleteFile(name);
            } catch {
                // ignore
            }
        };

        const hasAudioStream = async (fileName: string): Promise<boolean> => {
            const prevStage = activeStageIdRef.current;
            activeStageIdRef.current = null;
            try {
                // If there's no audio, this throws "matches no streams".
                await ffmpeg.exec(['-i', fileName, '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-']);
                return true;
            } catch {
                return false;
            } finally {
                activeStageIdRef.current = prevStage;
            }
        };

        try {
            // Write files
            setMessage('Writing files to memory...');
            await ffmpeg.writeFile('input.mp4', await fetchFile(videoFile));
            if (audioFile) {
                await ffmpeg.writeFile('input.mp3', await fetchFile(audioFile));
            }

            // Calculate effective duration after trim
            const effectiveDuration = Math.max(0, videoDuration - trimStart - trimEnd);
            const hasTrim = trimStart > 0 || trimEnd > 0;

            // Base stream names (updated if trimmed)
            let vMain = '[0:v]';
            let aMain = '[0:a]';
            let filterComplex: string[] = [];

            // 1. Apply Trim if needed
            if (hasTrim) {
                setMessage(`Trimming video: Start=${trimStart}s, End=${videoDuration - trimEnd}s`);
                // Trim Video
                filterComplex.push(`${vMain}trim=start=${trimStart}:end=${videoDuration - trimEnd},setpts=PTS-STARTPTS[v_trimmed]`);
                vMain = '[v_trimmed]';

                // Trim Audio (if exists)
                filterComplex.push(`${aMain}atrim=start=${trimStart}:end=${videoDuration - trimEnd},asetpts=PTS-STARTPTS[a_trimmed]`);
                aMain = '[a_trimmed]';
            }

            // Always use the multi-clip pipeline to support Intro/Outro defaults
            if (true || clips.length > 0) {
                // Low-memory multi-clip insertion pipeline (prevents frequent ffmpeg.wasm OOM):
                // 1) Normalize all clips to common format
                // 2) Render only required main segments
                // 3) Concat with concat demuxer (-c copy)
                // 4) Optional final pass for watermark/aspect/volume/background audio

                const baseDuration = Math.max(0, effectiveDuration);

                const trimmedStart = Math.max(0, trimStart);
                const trimmedEnd = Math.max(trimmedStart, videoDuration - Math.max(0, trimEnd));

                // Ensure even dimensions for yuv420p
                let mainW = Math.max(2, Math.floor(videoMeta.width || 2));
                let mainH = Math.max(2, Math.floor(videoMeta.height || 2));
                mainW = Math.floor(mainW / 2) * 2;
                mainH = Math.floor(mainH / 2) * 2;

                // Use a constant FPS for all generated segments to keep concat (stream copy) stable.
                const targetFps = 30;

                // Prepare clip files + normalization
                setMessage('Writing clip files...');

                // --- INTRO & OUTRO LOGIC ---
                // 1. Resolve Intro File
                let finalIntroFile: File | null = null;
                if (enableIntro) {
                    finalIntroFile = introFile;
                    if (!finalIntroFile) {
                        try {
                            const res = await fetch('/intro.mp4');
                            if (res.ok) {
                                const blob = await res.blob();
                                finalIntroFile = new File([blob], 'intro.mp4', { type: 'video/mp4' });
                            }
                        } catch (e) {
                            console.warn('Could not fetch default intro.mp4', e);
                        }
                    }
                }

                // 2. Resolve Outro File
                let finalOutroFile: File | null = null;
                if (enableOutro) {
                    finalOutroFile = outroFile;
                    if (!finalOutroFile) {
                        try {
                            const res = await fetch('/Outro.mp4');
                            if (res.ok) {
                                const blob = await res.blob();
                                finalOutroFile = new File([blob], 'Outro.mp4', { type: 'video/mp4' });
                            }
                        } catch (e) {
                            console.warn('Could not fetch default Outro.mp4', e);
                        }
                    }
                }

                // 3. Resolve Default Watermark
                let finalOverlayImageFile = overlayImageFile;
                if (!finalOverlayImageFile && overlayMode === 'image') {
                    try {
                        const res = await fetch('/bankai-developer-watermark.png');
                        if (res.ok) {
                            const blob = await res.blob();
                            finalOverlayImageFile = new File([blob], 'bankai-developer-watermark.png', { type: 'image/png' });
                        }
                    } catch (e) {
                        console.warn('Could not fetch default watermark', e);
                    }
                }

                // Helper to normalize any clip (Intro, Outro, or Insert)
                const normalizeClip = async (file: File, outName: string, label: string) => {
                    await ffmpeg.writeFile(`temp_${outName}`, await fetchFile(file));
                    const hasAudio = await hasAudioStream(`temp_${outName}`);

                    if (hasAudio) {
                        await execWithStage(label, [
                            '-i', `temp_${outName}`,
                            '-filter_complex', `[0:v]scale=${mainW}:${mainH},setsar=1,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v];[0:a]asetpts=PTS-STARTPTS[a]`,
                            '-map', '[v]', '-map', '[a]',
                            '-threads', String(encodeThreads),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                            '-c:a', 'aac', '-ar', '48000', '-ac', '2',
                            '-r', String(targetFps),
                            outName
                        ]);
                    } else {
                        await execWithStage(`${label} (silence)`, [
                            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
                            '-i', `temp_${outName}`,
                            '-filter_complex', `[1:v]scale=${mainW}:${mainH},setsar=1,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v];[0:a]asetpts=PTS-STARTPTS[a]`,
                            '-map', '[v]', '-map', '[a]',
                            '-threads', String(encodeThreads),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                            '-c:a', 'aac', '-shortest',
                            '-r', String(targetFps),
                            outName
                        ]);
                    }
                    await safeDeleteFile(`temp_${outName}`);
                };

                // Normalize Intro
                let introNormFile = '';
                if (finalIntroFile) {
                    introNormFile = 'intro_norm.mp4';
                    await normalizeClip(finalIntroFile, introNormFile, 'Normalize Intro');
                }

                // Normalize Outro
                let outroNormFile = '';
                if (finalOutroFile) {
                    outroNormFile = 'outro_norm.mp4';
                    await normalizeClip(finalOutroFile, outroNormFile, 'Normalize Outro');
                }

                // Normalize User Clips
                for (let i = 0; i < clips.length; i++) {
                    await ffmpeg.writeFile(`clip_${i}.mp4`, await fetchFile(clips[i].file));
                }

                const clipNormFiles: string[] = [];
                for (let i = 0; i < clips.length; i++) {
                    const inName = `clip_${i}.mp4`;
                    const outName = `clip_${i}_norm.mp4`;
                    // Reuse logic? Or just keep existing loop for safety. 
                    // Let's reuse the helper logic but inline for now to avoid refactoring too much.
                    // Actually, let's just call the helper!
                    // We need to construct a File object or just pass the name? 
                    // The helper takes a File. We already wrote it to disk. 
                    // Let's just adjust the helper to take a filename? No, let's just stick to the existing loop for user clips to minimize risk, 
                    // OR refactor slightly.
                    // To be safe and quick, I will keep the existing loop for user clips but use the same commands.

                    const clipHasAudio = await hasAudioStream(inName);
                    if (clipHasAudio) {
                        await execWithStage(`Normalize clip #${i + 1}`, [
                            '-i', inName,
                            '-filter_complex', `[0:v]scale=${mainW}:${mainH},setsar=1,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v];[0:a]asetpts=PTS-STARTPTS[a]`,
                            '-map', '[v]', '-map', '[a]',
                            '-threads', String(encodeThreads),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                            '-c:a', 'aac', '-ar', '48000', '-ac', '2',
                            '-r', String(targetFps),
                            outName
                        ]);
                    } else {
                        await execWithStage(`Normalize clip #${i + 1} (silence)`, [
                            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
                            '-i', inName,
                            '-filter_complex', `[1:v]scale=${mainW}:${mainH},setsar=1,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v];[0:a]asetpts=PTS-STARTPTS[a]`,
                            '-map', '[v]', '-map', '[a]',
                            '-threads', String(encodeThreads),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                            '-c:a', 'aac', '-shortest',
                            '-r', String(targetFps),
                            outName
                        ]);
                    }
                    clipNormFiles.push(outName);
                    await safeDeleteFile(inName);
                }


                const mainHasAudio = await hasAudioStream('input.mp4');
                const renderMainSegment = async (outName: string, ss: number, t: number) => {
                    if (t <= 0.001) return;
                    if (mainHasAudio) {
                        await execWithStage(`Render segment ${outName}`, [
                            '-ss', String(ss),
                            '-t', String(t),
                            '-i', 'input.mp4',
                            '-filter_complex', `[0:v]scale=${mainW}:${mainH},setsar=1,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v];[0:a]asetpts=PTS-STARTPTS[a]`,
                            '-map', '[v]', '-map', '[a]',
                            '-threads', String(encodeThreads),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                            '-c:a', 'aac', '-ar', '48000', '-ac', '2',
                            '-r', String(targetFps),
                            outName
                        ]);
                    } else {
                        await execWithStage(`Render segment ${outName} (silence)`, [
                            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
                            '-ss', String(ss),
                            '-t', String(t),
                            '-i', 'input.mp4',
                            '-filter_complex', `[1:v]scale=${mainW}:${mainH},setsar=1,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v];[0:a]asetpts=PTS-STARTPTS[a]`,
                            '-map', '[v]', '-map', '[a]',
                            '-threads', String(encodeThreads),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                            '-c:a', 'aac', '-shortest',
                            '-r', String(targetFps),
                            outName
                        ]);
                    }
                };

                // Sort all clips by time (time is based on the trimmed base timeline, before inserts).
                const sortedItems = clips
                    .map((c, idx) => ({
                        kind: 'clip' as const,
                        idx,
                        order: idx,
                        mode: c.mode,
                        duration: Math.max(0, c.duration),
                        time: (() => {
                            const t = Math.max(0, c.time);
                            if (c.mode === 'replace') {
                                return Math.min(t, Math.max(0, baseDuration - c.duration));
                            }
                            return Math.min(t, baseDuration);
                        })(),
                    }))
                    .sort((a, b) => (a.time - b.time) || (a.order - b.order));

                const segmentFiles: string[] = [];
                const duckIntervals: Array<{ start: number; end: number }> = [];

                let cursor = trimmedStart;
                let outCursor = 0;
                let segCount = 0;

                // Prepend Intro
                if (introNormFile && finalIntroFile) {
                    segmentFiles.push(introNormFile);
                    const meta = await getMeta(finalIntroFile);
                    outCursor += meta.duration;
                }

                for (const item of sortedItems) {
                    const itemStartOriginal = trimmedStart + item.time;
                    const safeStart = Math.max(cursor, itemStartOriginal);
                    const beforeDur = Math.max(0, safeStart - cursor);
                    if (beforeDur > 0.001) {
                        segCount += 1;
                        const partName = `part_${segCount}.mp4`;
                        await renderMainSegment(partName, cursor, beforeDur);
                        segmentFiles.push(partName);
                        outCursor += beforeDur;
                    }

                    // Add clip
                    const segFileName = clipNormFiles[item.idx];
                    segmentFiles.push(segFileName);
                    duckIntervals.push({ start: outCursor, end: outCursor + item.duration });
                    outCursor += item.duration;

                    if (item.kind === 'clip' && item.mode === 'replace') {
                        cursor = safeStart + item.duration;
                    } else {
                        cursor = safeStart;
                    }
                }

                // Tail of the main video
                const tailDur = Math.max(0, trimmedEnd - cursor);
                if (tailDur > 0.001) {
                    segCount += 1;
                    const partName = `part_${segCount}.mp4`;
                    await renderMainSegment(partName, cursor, tailDur);
                    segmentFiles.push(partName);
                    outCursor += tailDur;
                }

                // Append Outro
                if (outroNormFile && finalOutroFile) {
                    segmentFiles.push(outroNormFile);
                    const meta = await getMeta(finalOutroFile);
                    outCursor += meta.duration;
                }

                const outputDuration = outCursor;

                setMessage('Concatenating segments...');
                const concatList = segmentFiles.map((f) => `file ${f}`).join('\n') + '\n';
                await ffmpeg.writeFile('concat.txt', new TextEncoder().encode(concatList));
                await execWithStage('Concat (stream copy)', [
                    '-f', 'concat', '-safe', '0',
                    '-i', 'concat.txt',
                    '-c', 'copy',
                    'concat.mp4'
                ]);

                // Remux to regenerate clean timestamps; prevents duplicated frames / frozen tail.
                await execWithStage('Fix timestamps', [
                    '-fflags', '+genpts',
                    '-i', 'concat.mp4',
                    '-c', 'copy',
                    '-avoid_negative_ts', 'make_zero',
                    'concat_fix.mp4'
                ]);

                // Free large intermediate files before the final encode pass.
                // This avoids ffmpeg.wasm "Aborted()" (OOM/worker crash) especially on longer videos.
                await safeDeleteFile('concat.mp4');
                await safeDeleteFile('concat.txt');
                for (const f of segmentFiles) {
                    await safeDeleteFile(f);
                }

                const concatSource = 'concat_fix.mp4';

                const needsOverlayImage = removeWatermark && overlayMode === 'image' && !!finalOverlayImageFile;
                const needsFinalPass = audioFile || volume !== 100 || removeWatermark || aspectRatio !== 'original' || needsOverlayImage;

                if (!needsFinalPass) {
                    setMessage('Finalizing output (copy)...');
                    await execWithStage('Finalize (copy)', ['-i', concatSource, '-c', 'copy', 'output.mp4']);
                } else {
                    if (needsOverlayImage && finalOverlayImageFile) {
                        setMessage('Preparing Image Overlay...');
                        await ffmpeg.writeFile('overlay.png', await fetchFile(finalOverlayImageFile));
                    }

                    // Background audio ducking expression for multiple clip intervals
                    const duckExpr = duckIntervals.length
                        ? `if(gte(${duckIntervals
                            .map(({ start, end }) => `between(t,${start},${end})`)
                            .join('+')},1),0.2,1.0)`
                        : '1.0';

                    // Build final pass filter graph on a SINGLE video input to keep memory low.
                    const finalFilters: string[] = [];
                    let vOut = '[outv]';

                    // Reset timestamps to avoid negative/overflow PTS from concat/remux.
                    finalFilters.push('[0:v]setpts=PTS-STARTPTS[v0]');

                    // Video branch
                    if (removeWatermark && mainW > 0 && mainH > 0) {
                        let w = Math.floor(mainW * (watermarkWidth / 100)) - 4;
                        let h = Math.floor(mainH * (watermarkHeight / 100)) - 4;

                        const padX = Math.floor(mainW * (paddingX / 100));
                        const padY = Math.floor(mainH * (paddingY / 100));

                        w = Math.floor(w / 2) * 2;
                        h = Math.floor(h / 2) * 2;

                        let x = 0;
                        let y = 0;
                        switch (watermarkPosition) {
                            case 'TR': x = mainW - w - 2 - padX; y = 2 + padY; break;
                            case 'TL': x = 2 + padX; y = 2 + padY; break;
                            case 'BR': x = mainW - w - 2 - padX; y = mainH - h - 2 - padY; break;
                            case 'BL': x = 2 + padX; y = mainH - h - 2 - padY; break;
                        }

                        x = Math.floor(x / 2) * 2;
                        y = Math.floor(y / 2) * 2;
                        x = Math.max(2, Math.min(x, mainW - w - 2));
                        y = Math.max(2, Math.min(y, mainH - h - 2));

                        w = Math.max(2, w);
                        h = Math.max(2, h);

                        if (overlayMode === 'image' && needsOverlayImage) {
                            const imageInputIndex = audioFile ? 2 : 1;
                            // Use -loop 1 on input (standard for images), scale, and reset PTS.
                            finalFilters.push(
                                `[${imageInputIndex}:v]scale=${w}:${h},setsar=1,setpts=PTS-STARTPTS[img_scaled]`
                            );
                            // shortest=1 ensures we stop when the main video ends
                            finalFilters.push(`[v0][img_scaled]overlay=x=${x}:y=${y}:shortest=1[v_wm]`);
                        } else if (overlayMode === 'blur') {
                            finalFilters.push(`[v0]delogo=x=${x}:y=${y}:w=${w}:h=${h}[v_wm]`);
                        } else {
                            finalFilters.push(`[v0]null[v_wm]`);
                        }
                    } else {
                        finalFilters.push(`[v0]null[v_wm]`);
                    }

                    // Aspect Ratio Logic
                    if (aspectRatio !== 'original') {
                        const targetRatio = aspectRatio === '16:9' ? 16 / 9 : 9 / 16;
                        const currentRatio = mainW / mainH;
                        if (Math.abs(currentRatio - targetRatio) > 0.01) {
                            let newW = mainW;
                            let newH = mainH;
                            if (currentRatio > targetRatio) {
                                newH = Math.round(mainW / targetRatio);
                            } else {
                                newW = Math.round(mainH * targetRatio);
                            }
                            newW = Math.floor(newW / 2) * 2;
                            newH = Math.floor(newH / 2) * 2;
                            finalFilters.push(`[v_wm]pad=${newW}:${newH}:(ow-iw)/2:(oh-ih)/2:black,fps=${targetFps}[outv]`);
                        } else {
                            finalFilters.push(`[v_wm]fps=${targetFps}[outv]`);
                        }
                    } else {
                        finalFilters.push(`[v_wm]fps=${targetFps}[outv]`);
                    }

                    // Audio branch
                    if (audioFile) {
                        finalFilters.push(
                            `[0:a]asetpts=PTS-STARTPTS,volume=${volume / 100}[main_a]`,
                            `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=duration=${Math.max(0, outputDuration)},asetpts=PTS-STARTPTS,volume='${duckExpr}':eval=frame[bg_a]`,
                            `[main_a][bg_a]amix=inputs=2:duration=first:dropout_transition=2[outa]`
                        );
                    } else {
                        finalFilters.push(`[0:a]asetpts=PTS-STARTPTS,volume=${volume / 100}[outa]`);
                    }

                    const finalFilterString = finalFilters.join(';');
                    const finalInputs: string[] = ['-i', concatSource];
                    if (audioFile) finalInputs.push('-stream_loop', '-1', '-i', 'input.mp3');
                    if (needsOverlayImage) finalInputs.push('-loop', '1', '-framerate', String(targetFps), '-i', 'overlay.png');

                    setMessage('Executing FFmpeg (final pass)...');
                    await execWithStage('Final pass (filters)', [
                        ...finalInputs,
                        '-filter_complex', finalFilterString,
                        '-map', vOut, '-map', '[outa]',
                        '-threads', String(encodeThreads),
                        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac', '-shortest',
                        '-r', String(targetFps),
                        'output.mp4'
                    ]);
                }

            } else {
                // Just Merge (Simple) or Standalone
                let mapVideo = vMain;
                let mapAudio = '[outa]';

                if (audioFile) {
                    filterComplex.push(
                        `${aMain}volume=${volume / 100}[a0]`,
                        `[1:a]volume=1.0[a1]`,
                        `[a0][a1]amix=inputs=2:duration=first:dropout_transition=2[outa]`
                    );
                } else {
                    filterComplex.push(`${aMain}volume=${volume / 100}[outa]`);
                }

                if (removeWatermark && videoMeta.width > 0) {
                    // Calculate dimensions based on custom percentages - Reduced by 4px for safety
                    let w = Math.floor(videoMeta.width * (watermarkWidth / 100)) - 4;
                    let h = Math.floor(videoMeta.height * (watermarkHeight / 100)) - 4;

                    // Calculate Padding in pixels
                    const padX = Math.floor(videoMeta.width * (paddingX / 100));
                    const padY = Math.floor(videoMeta.height * (paddingY / 100));

                    // Ensure even dimensions
                    w = Math.floor(w / 2) * 2;
                    h = Math.floor(h / 2) * 2;

                    let x = 0;
                    let y = 0;

                    switch (watermarkPosition) {
                        case 'TR': x = videoMeta.width - w - 2 - padX; y = 2 + padY; break;
                        case 'TL': x = 2 + padX; y = 2 + padY; break;
                        case 'BR': x = videoMeta.width - w - 2 - padX; y = videoMeta.height - h - 2 - padY; break;
                        case 'BL': x = 2 + padX; y = videoMeta.height - h - 2 - padY; break;
                    }

                    // Safety: Ensure x, y are even
                    x = Math.floor(x / 2) * 2;
                    y = Math.floor(y / 2) * 2;

                    // Final Safety: Clamp to valid range [2, width-w-2]
                    x = Math.max(2, Math.min(x, videoMeta.width - w - 2));
                    y = Math.max(2, Math.min(y, videoMeta.height - h - 2));

                    w = Math.max(2, w);
                    h = Math.max(2, h);

                    if (overlayMode === 'image') {
                        if (overlayImageFile) {
                            setMessage('Preparing Image Overlay (Standalone)...');
                            await ffmpeg.writeFile('overlay.png', await fetchFile(overlayImageFile!));

                            // Determine input index for image
                            // Inputs: input.mp4 (0). 
                            // If audioFile: input.mp3 (1). Image is 2.
                            // If no audioFile: Image is 1.
                            const imageInputIndex = audioFile ? 2 : 1;

                            // We need to use vMain as base. vMain is a stream name (e.g. [v_trimmed] or [0:v])
                            // We need to scale image first.
                            filterComplex.push(
                                `[${imageInputIndex}:v]scale=${w}:${h},setsar=1,setpts=PTS-STARTPTS[img_scaled]`
                            );
                            filterComplex.push(`${vMain}[img_scaled]overlay=x=${x}:y=${y}:shortest=1[outv]`);
                            mapVideo = '[outv]';
                        } else {
                            // Image mode but no image -> No effect
                            filterComplex.push(`${vMain}null[outv]`);
                            mapVideo = '[outv]';
                        }
                    } else {
                        // Use vMain as input for delogo
                        filterComplex.push(`${vMain}delogo=x=${x}:y=${y}:w=${w}:h=${h}[outv]`);
                        mapVideo = '[outv]';
                    }
                }

                // Aspect Ratio Logic (Simple Mode)
                if (aspectRatio !== 'original') {
                    const targetRatio = aspectRatio === '16:9' ? 16 / 9 : 9 / 16;
                    const currentRatio = videoMeta.width / videoMeta.height;

                    if (Math.abs(currentRatio - targetRatio) > 0.01) {
                        let newW = videoMeta.width;
                        let newH = videoMeta.height;

                        if (currentRatio > targetRatio) {
                            // Video is wider than target -> Pad Height
                            newH = Math.round(videoMeta.width / targetRatio);
                        } else {
                            // Video is taller than target -> Pad Width
                            newW = Math.round(videoMeta.height * targetRatio);
                        }

                        // Ensure even dimensions
                        newW = Math.floor(newW / 2) * 2;
                        newH = Math.floor(newH / 2) * 2;

                        // We need to pad the current mapVideo
                        filterComplex.push(`${mapVideo}pad=${newW}:${newH}:(ow-iw)/2:(oh-ih)/2:black[outv_padded]`);
                        mapVideo = '[outv_padded]';
                        setMessage(`Applying Aspect Ratio Padding: ${newW}x${newH}`);
                    }
                }

                const filterString = filterComplex.join(';');
                const inputs = ['-i', 'input.mp4'];
                if (audioFile) inputs.push('-stream_loop', '-1', '-i', 'input.mp3');
                if (removeWatermark && overlayMode === 'image' && overlayImageFile) {
                    inputs.push('-loop', '1', '-framerate', '30', '-i', 'overlay.png');
                }

                setMessage('Executing FFmpeg command (Simple/Standalone)...');
                await execWithStage('Simple/Standalone', [
                    ...inputs,
                    '-filter_complex', filterString,
                    '-map', mapVideo, '-map', mapAudio,
                    '-threads', String(encodeThreads),
                    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest',
                    'output.mp4'
                ]);
            }

            setMessage('Reading output file...');
            const data = await ffmpeg.readFile('output.mp4');
            const blob = new Blob([new Uint8Array(data as any)], { type: 'video/mp4' });
            setOutputVideo(URL.createObjectURL(blob));
            setIsLoading(false);
            setMessage('Done!');
        } catch (e: any) {
            console.error(e);
            setMessage(`Error: ${e.message || 'Unknown error'}`);
            setIsLoading(false);
        }
    };

    const formatTime = (seconds: number) => {
        const mins = Math.floor(seconds / 60);
        const secs = Math.floor(seconds % 60);
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    };

    return (
        <div className="max-w-4xl mx-auto p-6 bg-gray-900 text-white rounded-xl shadow-lg">
            <h1 className="text-3xl font-bold mb-6 text-center bg-gradient-to-r from-blue-500 to-purple-500 bg-clip-text text-transparent">
                Video Audio Merger & Editor
            </h1>

            {!loaded ? (
                <div className="text-center text-yellow-400 animate-pulse">Loading FFmpeg core...</div>
            ) : (
                <div className="space-y-6">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        {/* 0. Intro & Outro (Optional) */}
                        <div className="bg-gray-800 p-4 rounded-lg md:col-span-2 border border-gray-700">
                            <h2 className="text-xl font-semibold mb-4 text-yellow-400">0. Intro & Outro <span className="text-sm text-gray-500">(Optional)</span></h2>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                <div>
                                    <div className="flex items-center justify-between mb-2">
                                        <label className="block text-sm text-gray-400">Intro Video</label>
                                        <label className="flex items-center space-x-2 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={enableIntro}
                                                onChange={(e) => setEnableIntro(e.target.checked)}
                                                className="w-4 h-4 text-yellow-600 rounded focus:ring-yellow-500"
                                            />
                                            <span className="text-xs text-yellow-400">Enable</span>
                                        </label>
                                    </div>
                                    {enableIntro && (
                                        <>
                                            <p className="text-xs text-gray-500 mb-2">Default: intro.mp4</p>
                                            <input
                                                type="file"
                                                accept="video/*"
                                                onChange={(e) => setIntroFile(e.target.files?.item(0) || null)}
                                                className="block w-full text-sm text-gray-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-yellow-600 file:text-white hover:file:bg-yellow-700"
                                            />
                                        </>
                                    )}
                                </div>
                                <div>
                                    <div className="flex items-center justify-between mb-2">
                                        <label className="block text-sm text-gray-400">Outro Video</label>
                                        <label className="flex items-center space-x-2 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={enableOutro}
                                                onChange={(e) => setEnableOutro(e.target.checked)}
                                                className="w-4 h-4 text-yellow-600 rounded focus:ring-yellow-500"
                                            />
                                            <span className="text-xs text-yellow-400">Enable</span>
                                        </label>
                                    </div>
                                    {enableOutro && (
                                        <>
                                            <p className="text-xs text-gray-500 mb-2">Default: Outro.mp4</p>
                                            <input
                                                type="file"
                                                accept="video/*"
                                                onChange={(e) => setOutroFile(e.target.files?.item(0) || null)}
                                                className="block w-full text-sm text-gray-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-yellow-600 file:text-white hover:file:bg-yellow-700"
                                            />
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>

                        <div className="bg-gray-800 p-4 rounded-lg">
                            <h2 className="text-xl font-semibold mb-4">1. Main Video</h2>
                            <input
                                type="file"
                                accept="video/*"
                                onChange={(e) => handleVideoUpload(e.target.files?.item(0) || null)}
                                className="block w-full text-sm text-gray-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-blue-600 file:text-white hover:file:bg-blue-700"
                            />
                            {videoDuration > 0 && (
                                <div className="mt-2 text-sm text-gray-400">
                                    <p>Duration: {formatTime(videoDuration)} ({videoMeta.width}x{videoMeta.height})</p>
                                    {(trimStart > 0 || trimEnd > 0) && (
                                        <p className="text-green-400">New Duration: {formatTime(Math.max(0, videoDuration - trimStart - trimEnd))}</p>
                                    )}
                                </div>
                            )}

                            {/* Trim Controls */}
                            {videoDuration > 0 && (
                                <div className="mt-4 pt-4 border-t border-gray-700">
                                    <h3 className="text-sm font-semibold text-blue-400 mb-2">Trim Video</h3>
                                    <div className="grid grid-cols-2 gap-4">
                                        <div>
                                            <label className="block text-xs text-gray-400 mb-1">Cut from Start (sec)</label>
                                            <input
                                                type="number"
                                                min="0"
                                                max={videoDuration - trimEnd}
                                                value={trimStart}
                                                onChange={(e) => setTrimStart(Math.min(Number(e.target.value), videoDuration - trimEnd))}
                                                className="w-full bg-gray-700 text-white rounded p-2 border border-gray-600 text-sm"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs text-gray-400 mb-1">Cut from End (sec)</label>
                                            <input
                                                type="number"
                                                min="0"
                                                max={videoDuration - trimStart}
                                                value={trimEnd}
                                                onChange={(e) => setTrimEnd(Math.min(Number(e.target.value), videoDuration - trimStart))}
                                                className="w-full bg-gray-700 text-white rounded p-2 border border-gray-600 text-sm"
                                            />
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* Watermark Removal UI */}
                            <div className="mt-4 pt-4 border-t border-gray-700">
                                <label className="flex items-center space-x-2 cursor-pointer mb-2">
                                    <input
                                        type="checkbox"
                                        checked={removeWatermark}
                                        onChange={(e) => setRemoveWatermark(e.target.checked)}
                                        className="w-4 h-4 text-blue-600 rounded focus:ring-blue-500"
                                    />
                                    <span className="text-sm font-medium text-red-400">Remove Watermark / Add Overlay</span>
                                </label>

                                {removeWatermark && (
                                    <div className="text-xs text-gray-400 mt-2">
                                        Settings below
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className="bg-gray-800 p-4 rounded-lg">
                            <h2 className="text-xl font-semibold mb-4">2. Background Audio <span className="text-sm text-gray-500">(Optional)</span></h2>
                            <input
                                type="file"
                                accept="audio/*"
                                onChange={(e) => setAudioFile(e.target.files?.item(0) || null)}
                                className="block w-full text-sm text-gray-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-purple-600 file:text-white hover:file:bg-purple-700"
                            />
                        </div>
                    </div>

                    {/* Watermark Controls (Moved outside for better visibility) */}
                    {removeWatermark && (
                        <div className="bg-gray-800 p-4 rounded-lg border border-red-900/50">
                            <h3 className="text-lg font-semibold text-red-400 mb-4">Overlay Settings</h3>

                            {/* Mode Toggle */}
                            <div className="flex items-center space-x-4 mb-4">
                                <label className="flex items-center space-x-2 cursor-pointer">
                                    <input
                                        type="radio"
                                        name="overlayMode"
                                        value="blur"
                                        checked={overlayMode === 'blur'}
                                        onChange={() => setOverlayMode('blur')}
                                        className="text-red-500 focus:ring-red-500"
                                    />
                                    <span className="text-sm">Blur Area</span>
                                </label>
                                <label className="flex items-center space-x-2 cursor-pointer">
                                    <input
                                        type="radio"
                                        name="overlayMode"
                                        value="image"
                                        checked={overlayMode === 'image'}
                                        onChange={() => setOverlayMode('image')}
                                        className="text-blue-500 focus:ring-blue-500"
                                    />
                                    <span className="text-sm">Image Overlay</span>
                                </label>
                            </div>

                            {overlayMode === 'image' && (
                                <div className="mb-4">
                                    <label className="block text-xs text-gray-400 mb-1">Select Image (Default: bankai-developer-watermark.png)</label>
                                    <input
                                        type="file"
                                        accept="image/*"
                                        onChange={(e) => setOverlayImageFile(e.target.files?.item(0) || null)}
                                        className="block w-full text-sm text-gray-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-blue-600 file:text-white hover:file:bg-blue-700"
                                    />
                                </div>
                            )}

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                                <div>
                                    <label className="block text-xs text-gray-400 mb-1">Position</label>
                                    <select
                                        value={watermarkPosition}
                                        onChange={(e) => setWatermarkPosition(e.target.value as any)}
                                        className="w-full bg-gray-700 text-white rounded p-2 border border-gray-600"
                                    >
                                        <option value="TR">Top-Right</option>
                                        <option value="TL">Top-Left</option>
                                        <option value="BR">Bottom-Right</option>
                                        <option value="BL">Bottom-Left</option>
                                    </select>
                                </div>
                                <div>
                                    <label className="block text-xs text-gray-400 mb-1">Width ({watermarkWidth}%)</label>
                                    <input
                                        type="range"
                                        min="5"
                                        max="50"
                                        value={watermarkWidth}
                                        onChange={(e) => setWatermarkWidth(Number(e.target.value))}
                                        className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs text-gray-400 mb-1">Height ({watermarkHeight}%)</label>
                                    <input
                                        type="range"
                                        min="5"
                                        max="50"
                                        value={watermarkHeight}
                                        onChange={(e) => setWatermarkHeight(Number(e.target.value))}
                                        className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs text-gray-400 mb-1">Horizontal Padding ({paddingX}%)</label>
                                    <input
                                        type="range"
                                        min="0"
                                        max="20"
                                        value={paddingX}
                                        onChange={(e) => setPaddingX(Number(e.target.value))}
                                        className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs text-gray-400 mb-1">Vertical Padding ({paddingY}%)</label>
                                    <input
                                        type="range"
                                        min="0"
                                        max="20"
                                        value={paddingY}
                                        onChange={(e) => setPaddingY(Number(e.target.value))}
                                        className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer"
                                    />
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Aspect Ratio Settings */}
                    <div className="bg-gray-800 p-6 rounded-xl border border-gray-700 shadow-sm hover:shadow-md transition-shadow">
                        <h3 className="text-lg font-bold text-transparent bg-clip-text bg-gradient-to-r from-blue-400 to-purple-400 mb-4">
                            Output Format / Aspect Ratio
                        </h3>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            {[
                                { value: 'original', label: 'Original', desc: 'Keep original dimensions' },
                                { value: '9:16', label: '9:16 (Shorts/Reels)', desc: 'Vertical for Mobile' },
                                { value: '16:9', label: '16:9 (Landscape)', desc: 'Horizontal for YouTube' }
                            ].map((option) => (
                                <label
                                    key={option.value}
                                    className={`relative flex flex-col items-center justify-center p-4 rounded-xl border-2 cursor-pointer transition-all duration-300 ${aspectRatio === option.value
                                        ? 'border-blue-500 bg-blue-500/10 shadow-[0_0_15px_rgba(59,130,246,0.5)] scale-105'
                                        : 'border-gray-600 bg-gray-700/50 hover:border-gray-500 hover:bg-gray-700'
                                        }`}
                                >
                                    <input
                                        type="radio"
                                        name="aspectRatio"
                                        value={option.value}
                                        checked={aspectRatio === option.value}
                                        onChange={() => setAspectRatio(option.value as any)}
                                        className="absolute opacity-0 w-0 h-0"
                                    />
                                    <span className={`text-lg font-bold mb-1 ${aspectRatio === option.value ? 'text-blue-400' : 'text-gray-200'}`}>
                                        {option.label}
                                    </span>
                                    <span className="text-xs text-gray-400 text-center">{option.desc}</span>
                                    {aspectRatio === option.value && (
                                        <div className="absolute top-2 right-2 w-3 h-3 bg-blue-500 rounded-full shadow-lg animate-pulse"></div>
                                    )}
                                </label>
                            ))}
                        </div>
                    </div>

                    <div className="bg-gray-800 p-4 rounded-lg">
                        <h2 className="text-xl font-semibold mb-4">3. Controls</h2>
                        <div className="flex items-center space-x-4">
                            <label className="w-32">Original Volume:</label>
                            <input
                                type="range"
                                min="0"
                                max="200"
                                value={volume}
                                onChange={(e) => setVolume(Number(e.target.value))}
                                className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer"
                            />
                            <span className="w-12 text-right">{volume}%</span>
                        </div>
                    </div>

                    <div className="bg-gray-800 p-4 rounded-lg border border-gray-700">
                        <h2 className="text-xl font-semibold mb-4 text-green-400">4. Clips (Optional)</h2>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                                <label className="block mb-2 text-sm">Add Clip Video</label>
                                <input
                                    type="file"
                                    accept="video/*"
                                    onChange={(e) => handleClipUpload(e.target.files?.item(0) || null)}
                                    className="block w-full text-sm text-gray-400 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-green-600 file:text-white hover:file:bg-green-700"
                                />
                                <p className="mt-2 text-xs text-gray-400 italic">Each clip can have its own mode + timing.</p>
                            </div>
                            <div className="text-sm text-gray-300">
                                <p>Base Duration (after trim): <span className="text-white font-semibold">{formatTime(Math.max(0, videoDuration - trimStart - trimEnd))}</span></p>
                                <p>Output Duration (after clips): <span className="text-white font-semibold">{formatTime(
                                    Math.max(0, videoDuration - trimStart - trimEnd)
                                    + clips.filter(c => c.mode === 'insert').reduce((s, c) => s + c.duration, 0)
                                )}</span></p>
                                <p className="text-xs text-gray-500 mt-1">Replace keeps duration same; Insert increases duration.</p>
                            </div>
                        </div>

                        {clips.length > 0 && (
                            <div className="mt-4 space-y-4">
                                {clips.map((clip, idx) => (
                                    <div key={clip.id} className="bg-gray-900/50 border border-gray-700 rounded-lg p-4">
                                        <div className="flex items-center justify-between gap-4">
                                            <div>
                                                <p className="text-sm font-semibold text-white">Clip #{idx + 1}: <span className="text-gray-300">{clip.file.name}</span></p>
                                                <p className="text-xs text-gray-400">Duration: {formatTime(clip.duration)}</p>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => setClips(prev => prev.filter(c => c.id !== clip.id))}
                                                className="text-xs px-3 py-1 rounded bg-red-600 hover:bg-red-700 text-white"
                                            >
                                                Remove
                                            </button>
                                        </div>

                                        <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-4">
                                            <div>
                                                <label className="block mb-2 text-sm">Timing (base timeline): {formatTime(clip.time)}</label>
                                                <input
                                                    type="range"
                                                    min="0"
                                                    max={Math.max(0, videoDuration - trimStart - trimEnd) || 100}
                                                    step="0.1"
                                                    value={clip.time}
                                                    onChange={(e) => {
                                                        const value = Number(e.target.value);
                                                        setClips(prev => prev.map(c => (c.id === clip.id ? { ...c, time: value } : c)));
                                                    }}
                                                    disabled={!videoDuration}
                                                    className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer"
                                                />
                                                <div className="flex justify-between text-xs text-gray-500 mt-1">
                                                    <span>0:00</span>
                                                    <span>{formatTime(Math.max(0, videoDuration - trimStart - trimEnd))}</span>
                                                </div>
                                            </div>
                                            <div>
                                                <div className="text-sm font-medium text-gray-300 mb-2">Mode:</div>
                                                <div className="flex items-center space-x-6">
                                                    <label className="flex items-center space-x-2 cursor-pointer">
                                                        <input
                                                            type="radio"
                                                            name={`clip-mode-${clip.id}`}
                                                            value="insert"
                                                            checked={clip.mode === 'insert'}
                                                            onChange={() => setClips(prev => prev.map(c => (c.id === clip.id ? { ...c, mode: 'insert' } : c)))}
                                                            className="text-green-500 focus:ring-green-500"
                                                        />
                                                        <span className="text-sm">Insert (Extend)</span>
                                                    </label>
                                                    <label className="flex items-center space-x-2 cursor-pointer">
                                                        <input
                                                            type="radio"
                                                            name={`clip-mode-${clip.id}`}
                                                            value="replace"
                                                            checked={clip.mode === 'replace'}
                                                            onChange={() => setClips(prev => prev.map(c => (c.id === clip.id ? { ...c, mode: 'replace' } : c)))}
                                                            className="text-red-500 focus:ring-red-500"
                                                        />
                                                        <span className="text-sm">Replace (Same Duration)</span>
                                                    </label>
                                                </div>
                                                <p className="text-xs text-gray-400 mt-2 italic">
                                                    {clip.mode === 'insert'
                                                        ? 'Clip will be added, increasing total duration.'
                                                        : 'Clip will replace the same-length segment, keeping duration same.'}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>


                    <button
                        onClick={processVideo}
                        disabled={isLoading || !videoFile}
                        className={`w-full py-4 rounded-lg font-bold text-lg transition-all ${isLoading || !videoFile
                            ? 'bg-gray-600 cursor-not-allowed'
                            : 'bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 shadow-lg hover:shadow-xl'
                            }`}
                    >
                        {isLoading ? 'Processing...' : 'Merge & Process'}
                    </button>

                    {isLoading && (
                        <div className="space-y-3">
                            {execStages.length === 0 ? (
                                <div className="w-full bg-gray-700 rounded-full h-2.5">
                                    <div
                                        className="bg-blue-600 h-2.5 rounded-full transition-all duration-300"
                                        style={{ width: `${progress}%` }}
                                    ></div>
                                </div>
                            ) : (
                                execStages.map((s) => (
                                    <div key={s.id}>
                                        <div className="flex items-center justify-between text-xs text-gray-300 mb-1">
                                            <span>{s.label}</span>
                                            <span>{Math.round(s.progress)}%</span>
                                        </div>
                                        <div className="w-full bg-gray-700 rounded-full h-2.5">
                                            <div
                                                className={`${s.colorClass} h-2.5 rounded-full transition-all duration-300`}
                                                style={{ width: `${s.progress}%` }}
                                            ></div>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    )}

                    <div className="bg-black p-4 rounded text-xs font-mono h-40 overflow-y-auto text-green-400 border border-gray-700">
                        <p className="text-white font-bold mb-2">Logs:</p>
                        {logs.map((log, i) => (
                            <div key={i}>{log}</div>
                        ))}
                        <div className="text-yellow-400 mt-2">{message}</div>
                    </div>

                    {outputVideo && (
                        <div className="mt-8 bg-gray-800 p-6 rounded-xl animate-fade-in">
                            <h2 className="text-2xl font-bold mb-4 text-center">Result</h2>
                            <video
                                controls
                                src={outputVideo}
                                className="w-full rounded-lg shadow-2xl border border-gray-700"
                            ></video>
                            <a
                                href={outputVideo}
                                download="merged_video.mp4"
                                className="block mt-4 text-center text-blue-400 hover:text-blue-300 underline"
                            >
                                Download Video
                            </a>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

"use client";
/** Choose a photo, drag to place it, zoom, and get a 512 px square WebP. Done in the browser. */
import { useEffect, useRef, useState } from "react";
import { Button } from "@mizuhiki/ui";
import s from "./onboarding.module.css";

/** PNG, JPEG or WebP by magic bytes (as services/api routes/blobs.ts imageType). */
function isImage(b: Uint8Array): boolean {
  const png = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  const jpeg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const webp =
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50;
  return png || jpeg || webp;
}

export function AvatarCrop({
  file,
  onDone,
  onCancel,
  onPickAgain,
}: {
  file: File;
  onDone: (blob: Blob) => void;
  onCancel: () => void;
  /** Open the file picker again (after a file that is not a readable image). */
  onPickAgain?: (() => void) | undefined;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [off, setOff] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const refuse = () => {
      if (live) setError("This file is not an image we can read. Try a PNG, JPEG or WebP.");
    };
    // The same check Mizuhiki's server makes on /media: a PNG, JPEG or WebP by its first bytes, whatever its name.
    // Anything else is refused before the browser is asked to draw it.
    void file
      .slice(0, 12)
      .arrayBuffer()
      .then((head) => {
        if (!live) return;
        if (!isImage(new Uint8Array(head))) return refuse();
        const url = URL.createObjectURL(file);
        const i = new Image();
        // The address is let go once the browser has finished with it, never while it is still reading it.
        i.onload = () => {
          URL.revokeObjectURL(url);
          if (live) setImg(i);
        };
        i.onerror = () => {
          URL.revokeObjectURL(url);
          refuse();
        };
        i.src = url;
      }, refuse);
    return () => {
      live = false;
    };
  }, [file]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !img) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const S = c.width;
    const base = Math.max(S / img.width, S / img.height) * zoom;
    const w = img.width * base;
    const h = img.height * base;
    ctx.clearRect(0, 0, S, S);
    ctx.drawImage(img, (S - w) / 2 + off.x, (S - h) / 2 + off.y, w, h);
  }, [img, zoom, off]);

  const save = () => {
    canvas.current?.toBlob(
      (b) => (b ? onDone(b) : setError("Could not make the image. Try another photo.")),
      "image/webp",
      0.9,
    );
  };

  // A file that is not an image: only the reason and the way on, no empty crop circle or zoom to play with.
  if (error && !img)
    return (
      <div className={s.crop}>
        <p className={s.err} role="alert">
          {error}
        </p>
        <div className={s.actions}>
          {onPickAgain ? (
            <Button variant="cord" icon="image" onClick={onPickAgain}>
              Choose another photo
            </Button>
          ) : null}
          <Button variant="line" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    );

  return (
    <div className={s.crop}>
      {error ? (
        <p className={s.err} role="alert">
          {error}
        </p>
      ) : null}
      <div className={s.cropStage}>
        <canvas
          ref={canvas}
          width={512}
          height={512}
          className={s.cropCanvas}
          aria-label="Drag to place your photo"
          onPointerDown={(e) => {
            (e.target as HTMLElement).setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, ox: off.x, oy: off.y };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            const k = 512 / (e.currentTarget.getBoundingClientRect().width || 512);
            setOff({ x: d.ox + (e.clientX - d.x) * k, y: d.oy + (e.clientY - d.y) * k });
          }}
          onPointerUp={() => (drag.current = null)}
        />
      </div>
      <label className={s.zoom}>
        Zoom
        <input
          type="range"
          min={1}
          max={3}
          step={0.01}
          value={zoom}
          onChange={(e) => setZoom(Number(e.target.value))}
        />
      </label>
      <div className={s.actions}>
        <Button
          variant="ghost"
          onClick={() => {
            setZoom(1);
            setOff({ x: 0, y: 0 });
          }}
        >
          Reset
        </Button>
        <Button variant="line" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="cord" onClick={save} disabled={!img}>
          Use this photo
        </Button>
      </div>
    </div>
  );
}

'use client';

import { useEffect, useRef, useState } from 'react';

/** The picture of a video, over what stands in for it: that shows again when this does not load. */
export function StillPicture({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  // It may have failed before React attaches onError: checked once, on mount.
  useEffect(() => {
    const img = image.current;
    if (img?.complete && img.naturalWidth === 0) setFailed(true);
  }, []);
  if (failed) return null;
  return (
    <picture className="sp-contents">
      <img
        ref={image}
        src={src}
        alt=""
        width={480}
        height={360}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
    </picture>
  );
}

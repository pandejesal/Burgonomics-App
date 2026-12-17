import * as React from "react";

interface SafeImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  fallbackSrc?: string;
}

/**
 * An image component that attempts to load a primary source (e.g. local assets / custom uploaded images)
 * and gracefully falls back to a high-quality curated Unsplash image if the primary fails to load.
 */
const DEFAULT_PLACEHOLDER =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='100' height='100' viewBox='0 0 24 24' fill='none' stroke='%23f97316' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'><path d='M12 2a9 9 0 0 1 9 9H3a9 9 0 0 1 9-9z'/><path d='M3 13h18'/><path d='M4 17h16a2 2 0 0 1 2 2v1H2v-1a2 2 0 0 1 2-2z'/></svg>";

interface ImageState {
  src: string;
  /** Present only while the responsive candidates are still trusted. */
  srcSet?: string;
}

export function SafeImage({
  src,
  fallbackSrc,
  srcSet,
  sizes,
  alt = "",
  decoding = "async",
  ...props
}: SafeImageProps) {
  // Always prefer a real menu photo — local /images/menu paths are guaranteed to exist, so treat them as primary.
  const primarySrc = src || fallbackSrc || DEFAULT_PLACEHOLDER;
  const [image, setImage] = React.useState<ImageState>({ src: primarySrc, srcSet });

  React.useEffect(() => {
    setImage({ src: src || fallbackSrc || DEFAULT_PLACEHOLDER, srcSet });
  }, [src, fallbackSrc, srcSet]);

  const handleError = () => {
    // Three-step chain: primary -> explicit fallback -> bundled placeholder.
    // The old `!hasError` guard stopped after the first failure, so a failing
    // fallback left a broken-image glyph instead of the placeholder.
    //
    // A failed `srcSet` candidate is its own step, ahead of the fallback: the
    // candidate may 404 while the original is fine, so retry the plain `src`
    // before giving up on this photo. `src` is never removed from the element,
    // so dropping `srcSet` is the whole recovery.
    if (image.srcSet) {
      setImage({ src: image.src, srcSet: undefined });
      return;
    }
    if (image.src === DEFAULT_PLACEHOLDER) return;
    if (fallbackSrc && image.src !== fallbackSrc) {
      setImage({ src: fallbackSrc, srcSet: undefined });
      return;
    }
    setImage({ src: DEFAULT_PLACEHOLDER, srcSet: undefined });
  };

  return (
    <img
      src={image.src}
      srcSet={image.srcSet}
      sizes={image.srcSet ? sizes : undefined}
      alt={alt}
      onError={handleError}
      decoding={decoding}
      referrerPolicy="no-referrer"
      {...props}
    />
  );
}

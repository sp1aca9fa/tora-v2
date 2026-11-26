// Downloads product pictures once and stores them as small WebP thumbnails (requirements S5c), so
// the web app serves them itself. Runs on the home PC after the collectors, at the polite pace.
import { type Db, type VariantListing, productsNeedingImages, saveProductImage } from '@tora/db';
import sharp from 'sharp';
import { BlockedError, type PoliteHttp, RequestCapError, errorText } from './http';

/** Longest side of a stored thumbnail, in pixels. */
export const THUMBNAIL_SIZE = 400;

/** Any image -> WebP of at most THUMBNAIL_SIZE px per side (never enlarged). */
export async function toThumbnail(input: Buffer) {
  const { data, info } = await sharp(input)
    .rotate()
    .resize({
      width: THUMBNAIL_SIZE,
      height: THUMBNAIL_SIZE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 78 })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** A source's lock, or null when another run holds it (`lockSourceWaiting`). */
export type SourceLock = (source: string) => Promise<{ release: () => void } | null>;

/**
 * Pictures are a read of the collect ("Refusals"): a site refused today (`leave`) and a picture
 * host refused today (`hostRefused`, asked again before each picture, so a host another collect
 * refused meanwhile waits too) are left out, each site's lock is taken before its first picture
 * (one held by another run waits for the next collect), and a refusal stops the pictures at once
 * (the client sends nothing more). A picture's sites are every site whose listings' pictures are
 * on its host: a host several sites share takes every one's lock, and a host no listing uses
 * takes none. A refusal always names the host (`blockedHost`), which the caller keeps so the host
 * is left alone for the rest of the day, and names a site when one is known (`blocked`, which the
 * caller records as a blocked run): a listing's picture its listing's site, a product's own link
 * the one site whose listings use its host. An own link on a host several sites share, or one no
 * listing uses, names no site (which one refused is not known).
 */
export async function downloadProductImages(
  db: Db,
  http: PoliteHttp,
  options: {
    limit?: number;
    log?: (message: string) => void;
    /** Listings never preferred for the picture (the collectors' `variantListing`). */
    isVariant?: VariantListing;
    /** Sources left alone for the rest of the day (a refusal today). */
    leave?: ReadonlySet<string>;
    /** Whether a picture host is left alone for the rest of the day (a refusal today). */
    hostRefused?: (host: string) => boolean;
    lock?: SourceLock;
  } = {},
): Promise<{ saved: number; failed: number; blocked: string | null; blockedHost: string | null }> {
  const log = options.log ?? (() => {});
  let saved = 0;
  let failed = 0;
  const locks = new Map<string, { release: () => void } | null>();
  const wanted = await productsNeedingImages(
    db,
    options.limit ?? 30,
    options.isVariant,
    options.leave,
    options.hostRefused,
  );
  try {
    for (const product of wanted) {
      if (!/^https:\/\//.test(product.imageUrl)) continue;
      const { sources } = product;
      if (product.host && options.hostRefused?.(product.host)) {
        log(`image for ${product.id}: ${product.host} refused today, it waits`);
        continue;
      }
      if (options.lock) {
        let held = false;
        for (const source of sources) {
          if (!locks.has(source)) {
            const lock = await options.lock(source);
            locks.set(source, lock);
            if (!lock) log(`${source}: another run is reading it, its pictures wait`);
          }
          if (!locks.get(source)) held = true;
        }
        if (held) continue;
      }
      try {
        const { data } = await http.bytes(product.imageUrl);
        const thumb = await toThumbnail(data);
        await saveProductImage(db, {
          productId: product.id,
          bytes: thumb.data,
          contentType: 'image/webp',
          width: thumb.width,
          height: thumb.height,
          sourceUrl: product.imageUrl,
        });
        saved++;
      } catch (error) {
        if (error instanceof BlockedError) {
          log(`image for ${product.id}: refused (${errorText(error)}), pictures stopped`);
          // A listing's picture: its listing's site refused. An own link: the one site on its
          // host; several, or none: which one is not known, no site is named. The host always.
          const site = product.listing ?? (sources.length === 1 ? sources[0]! : null);
          return { saved, failed, blocked: site, blockedHost: product.host };
        }
        if (error instanceof RequestCapError) throw error;
        failed++;
        log(`image for ${product.id} failed: ${String(error)}`);
      }
    }
  } finally {
    for (const lock of locks.values()) lock?.release();
  }
  return { saved, failed, blocked: null, blockedHost: null };
}

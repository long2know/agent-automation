import type { ReactNode } from "react";

export function webUrl(href?: string) {
  if (!href || !/^https?:\/\/[^/?#]/i.test(href) || /[\s\\\p{Cc}\p{Cf}]/u.test(href)) return;
  const url = URL.parse(href);
  if (url && !url.username && !url.password) return url;
}

export function WebLink({ url, children }: { url: URL; children: ReactNode }) {
  return (
    <a href={url.href} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer">
      {children}
    </a>
  );
}

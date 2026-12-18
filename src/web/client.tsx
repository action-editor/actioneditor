/**
 * The app's link, lazily loaded component and image for pages, on TanStack
 * Router. Their props are those of Next.js's `next/link`, `next/dynamic` and
 * `next/image`, which the pages were written against. link.ts, dynamic.ts and
 * image.ts export from here.
 */
import { Link as RouterLink } from "@tanstack/react-router";
import {
	type AnchorHTMLAttributes,
	type ComponentType,
	type ImgHTMLAttributes,
	lazy,
	type ReactNode,
	type ScriptHTMLAttributes,
	Suspense,
	useEffect,
	useState,
} from "react";

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
	href: string;
	prefetch?: boolean | null;
	replace?: boolean;
	scroll?: boolean;
};

/** Another site, a download or a non-page address is a plain link. */
function isPlainHref(href: string): boolean {
	// `/` is a full page load: what it shows is decided per host on the server.
	return /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href) || href.startsWith("/api/") || href === "/";
}

export function Link({ href, prefetch: _prefetch, replace, scroll: _scroll, ...rest }: LinkProps) {
	if (isPlainHref(href) || rest.target || rest.download !== undefined) {
		return <a href={href} {...rest} />;
	}
	// `to` is typed to the route tree; these are addresses made at run time.
	return <RouterLink to={href as never} replace={replace} {...rest} />;
}

type Loader<P> = () => Promise<ComponentType<P> | { default: ComponentType<P> }>;
type DynamicOptions = { ssr?: boolean; loading?: () => ReactNode };

/** A lazily loaded component, optionally only in the browser. */
// biome-ignore lint/complexity/noBannedTypes: a component with no props, as React types one
export function dynamic<P = {}>(loader: Loader<P>, options: DynamicOptions = {}) {
	const Lazy = lazy(async () => {
		const mod = await loader();
		return "default" in mod ? mod : { default: mod };
	});
	const fallback = options.loading ? options.loading() : null;
	return function Dynamic(props: P) {
		const [mounted, setMounted] = useState(options.ssr !== false);
		useEffect(() => setMounted(true), []);
		if (!mounted) return <>{fallback}</>;
		return (
			<Suspense fallback={fallback}>
				<Lazy {...(props as P & React.JSX.IntrinsicAttributes)} />
			</Suspense>
		);
	};
}

type ImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
	src: string | { src: string };
	fill?: boolean;
	priority?: boolean;
	unoptimized?: boolean;
	quality?: number;
};

/** An image with no optimizer: the file itself. */
export function Image({ src, fill, priority, unoptimized: _u, quality: _q, style, alt, ...rest }: ImageProps) {
	return (
		// biome-ignore lint/performance/noImgElement: this is the image element
		<img
			src={typeof src === "string" ? src : src.src}
			alt={alt ?? ""}
			loading={priority ? "eager" : (rest.loading ?? "lazy")}
			decoding="async"
			style={fill ? { position: "absolute", inset: 0, width: "100%", height: "100%", ...style } : style}
			{...rest}
		/>
	);
}

type ScriptProps = ScriptHTMLAttributes<HTMLScriptElement> & {
	strategy?: "beforeInteractive" | "afterInteractive" | "lazyOnload";
	onLoad?: () => void;
	onReady?: () => void;
	onError?: () => void;
};

/** next/script: adds the script once the page is interactive. */
export function Script({ src, strategy: _s, onLoad, onReady, onError, id, children, ...rest }: ScriptProps) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: load once per src
	useEffect(() => {
		if (!src) return;
		const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
		if (existing) {
			onReady?.();
			return;
		}
		const el = document.createElement("script");
		el.src = src;
		el.async = true;
		if (id) el.id = id;
		for (const [key, value] of Object.entries(rest)) {
			if (typeof value === "string") el.setAttribute(key, value);
		}
		el.onload = () => {
			onLoad?.();
			onReady?.();
		};
		el.onerror = () => onError?.();
		document.head.appendChild(el);
	}, [src]);
	if (!src && typeof children === "string") {
		// biome-ignore lint/security/noDangerouslySetInnerHtml: inline script from our own code
		return <script id={id} dangerouslySetInnerHTML={{ __html: children }} />;
	}
	return null;
}

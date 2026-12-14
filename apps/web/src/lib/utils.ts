import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}

export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & { ref?: U | null };

export function formatBytes(n: number) {
	const scale = n >= 2 ** 30 ? 3 : n >= 2 ** 20 ? 2 : n >= 1024 ? 1 : 0;
	return (n / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + ["bytes", "KiB", "MiB", "GiB"][scale];
}

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function UserAvatar({ seed, className = 'h-8 w-8' }: { seed: string; className?: string }) {
  const hash = hashString(seed.trim().toLowerCase());
  const hueA = hash % 360;
  const hueB = (hash >>> 9) % 360;
  const angle = (hash >>> 18) % 360;
  return (
    <div
      aria-hidden="true"
      className={`${className} shrink-0 rounded-full border border-border`}
      style={{
        backgroundImage: `linear-gradient(${angle}deg, hsl(${hueA} 78% 56%), hsl(${hueB} 72% 48%))`,
      }}
    />
  );
}

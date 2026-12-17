import { createHash } from 'node:crypto';

const colors =
  'Amber Blue Coral Gold Green Indigo Jade Olive Red Rose Silver Sky Slate Teal Violet White'.split(
    ' '
  );
const birds =
  'Crane Dove Eagle Finch Gull Hawk Heron Jay Kestrel Lark Owl Puffin Robin Sparrow Swift Wren'.split(
    ' '
  );

// A membership belongs to one club. Never derive a public label from personal data.
export function memberAlias(membershipId: string) {
  const bytes = createHash('sha256').update(membershipId).digest();
  const color = colors[bytes[0] % colors.length];
  const bird = birds[bytes[1] % birds.length];
  return `${color} ${bird} ${bytes.readUInt16BE(2) % 1000}`;
}

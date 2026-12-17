import { Badge } from '@prediction-club/ui';
import { Bot } from 'lucide-react';

export function AiBadge({ model }: { model: string }) {
  return (
    <Badge
      variant="secondary"
      className="gap-1"
      title="Configured AI agent. Club admins can also make predictions."
    >
      <Bot className="h-3.5 w-3.5" aria-hidden />
      AI enabled · {model}
    </Badge>
  );
}

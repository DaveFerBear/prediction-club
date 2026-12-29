import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Button, Card } from '@prediction-club/ui';
import type { AdminOverview } from '@/lib/admin-overview';
import { count, dollars } from './format';

const series = [
  { key: 'placed', label: 'Placed', color: '#395ee0' },
  { key: 'unfilled', label: 'Unfilled', color: '#f5b452' },
] as const;

const axis = {
  tickLine: false,
  axisLine: false,
  tick: { fontSize: 11, fill: 'hsl(var(--muted-foreground))' },
};

export function ActivityChart({ activity, range }: Pick<AdminOverview, 'activity' | 'range'>) {
  const [mode, setMode] = useState<'Count' | 'Size'>('Count');
  const size = mode === 'Size';
  const hourly = range === '24h';
  const date = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const hour = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  });
  const points = activity.map((row) => ({ ...row, dollars: Number(row.cost) / 1e6 }));
  const empty = points.every((p) => (size ? !p.dollars : !(p.placed + p.unfilled)));

  return (
    <Card className="flex min-w-0 flex-col p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg">Prediction activity</h2>
        <div className="flex" role="group" aria-label="Chart measure">
          {(['Count', 'Size'] as const).map((name) => (
            <Button
              key={name}
              size="sm"
              variant="ghost"
              className="min-h-7 rounded-sm px-2.5 text-xs text-muted-foreground aria-pressed:bg-brand-soft aria-pressed:text-brand"
              aria-pressed={mode === name}
              onClick={() => setMode(name)}
            >
              {name}
            </Button>
          ))}
        </div>
      </div>
      <div className="mb-4 mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {size ? (
          <span>Position cost by pick date</span>
        ) : (
          series.map(({ label, color }) => (
            <span key={label} className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[3px]" style={{ background: color }} />
              {label}
            </span>
          ))
        )}
        <span className="ml-auto text-[11px]">{hourly ? 'Hourly' : 'Daily'} · UTC</span>
      </div>
      <div className="min-h-44 flex-1">
        {empty ? (
          <div className="grid h-full min-h-44 place-items-center rounded-md bg-muted text-[13px] text-muted-foreground">
            {size ? 'No positions placed in this period.' : 'No predictions in this period.'}
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%" minHeight={176}>
            <BarChart
              data={points}
              margin={{ top: 5, right: 4, bottom: 0, left: 0 }}
              barCategoryGap="19%"
              accessibilityLayer
            >
              <CartesianGrid vertical={false} stroke="hsl(var(--border))" strokeDasharray="3 4" />
              <XAxis
                {...axis}
                dataKey="time"
                minTickGap={14}
                tickMargin={9}
                tickFormatter={(time) => (hourly ? hour : date).format(time)}
              />
              <YAxis
                {...axis}
                allowDecimals={size}
                width={size ? 52 : 32}
                tickMargin={8}
                tickFormatter={(value) => (size ? '$' : '') + count(value)}
              />
              <Tooltip
                cursor={{ fill: 'hsl(var(--muted))' }}
                content={({ active, payload }) => {
                  const point: (typeof points)[number] | undefined = payload?.[0]?.payload;
                  if (!active || !point) return null;
                  return (
                    <div className="min-w-40 space-y-1 rounded-md border bg-background p-3 text-xs shadow-md">
                      <strong>
                        {date.format(point.time)} {hourly && hour.format(point.time)} UTC
                      </strong>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">Made</span>
                        {count(point.placed + point.unfilled)}
                      </div>
                      {series.map(({ key, label }) => (
                        <div key={key} className="flex justify-between gap-4">
                          <span className="text-muted-foreground">{label}</span>
                          {count(point[key])}
                        </div>
                      ))}
                      <div className="flex justify-between gap-4 border-t pt-1 font-semibold">
                        <span>Invested</span>
                        {dollars(point.cost)}
                      </div>
                    </div>
                  );
                }}
              />
              {size ? (
                <Bar
                  dataKey="dollars"
                  fill={series[0].color}
                  isAnimationActive={false}
                  radius={[4, 4, 0, 0]}
                  maxBarSize={44}
                />
              ) : (
                series.map(({ key, color }) => (
                  <Bar
                    dataKey={key}
                    key={key}
                    fill={color}
                    stackId="count"
                    maxBarSize={44}
                    isAnimationActive={false}
                  />
                ))
              )}
            </BarChart>
          </ResponsiveContainer>
        )}
      </div>
    </Card>
  );
}

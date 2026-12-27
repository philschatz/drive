import { Fragment } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { DataGridChartSeries } from '../../../../shared/schemas/datagrid';
import {
  layoutStackedBars, seriesOrder, seriesFill, formatChartValue, formatAxisTick,
  type ChartData, type BarSegment,
} from './charts';

/** What the readout is about: a segment (a series in a bar), or a whole series
 *  picked in the legend (`bar` null). A segment that was clicked or tapped is
 *  `held`: it stays when the pointer goes, where one only pointed at does not. */
type Active = { series: number; bar: number | null; held?: boolean };

/**
 * A stacked horizontal bar chart: one bar per label, top to bottom in source
 * order, a segment per series. Sizes are percentages of the plot, so the chart
 * fits whatever width it is given without scaling its text.
 *
 * Colour alone cannot name a series (a chart may have a dozen or more), so:
 * the legend lists them in stacking order, pointing at or tapping a segment
 * names it and its value in the readout above the bars, and every value is in
 * the table underneath, which is also how the chart is read without a pointer.
 * A pointer anywhere on a bar's row finds the nearest segment, so a sliver of
 * a segment is as easy to hit as a wide one.
 *
 * A tap has to hold what it names. After a touch, Chrome sends the mouse
 * events a mouse would have (move, down, up, click) and then a `mouseleave`,
 * so a readout that the leaving pointer always cleared never showed on a phone.
 */
export function StackedBarChart({ series, data }: {
  /** The chart's series as stored: order and colours. */
  series: Record<string, DataGridChartSeries>;
  data: ChartData;
}) {
  const [active, setActive] = useState<Active | null>(null);
  const layout = useMemo(() => layoutStackedBars(data), [data]);

  // A series keeps its colour by its place in the chart, not among the series
  // that happen to have values: one whose row is gone does not repaint the rest.
  const shown = useMemo(() => {
    const order = seriesOrder(series);
    return data.series.map((s, i) => {
      const at = order.indexOf(s.id);
      const slot = at === -1 ? i : at;
      return {
        name: s.name ?? `Series ${slot + 1}`,
        fill: seriesFill(slot, series[s.id]?.color),
      };
    });
  }, [series, data]);
  const labels = data.labels.map((l, i) => l ?? String(i + 1));

  const hasNumbers = layout.bars.some(b => b.total !== null);
  if (data.series.length === 0 || data.labels.length === 0 || !hasNumbers) {
    return (
      <p className="mt-3 text-sm text-on-surface-variant" data-testid="chart-empty">
        The cells this chart reads hold no numbers.
      </p>
    );
  }

  const span = layout.max - layout.min;
  const pct = (v: number) => ((v - layout.min) / span) * 100;

  /** The segment of a bar under (or nearest to) a pointer's x position. */
  const segmentAt = (bar: number, track: HTMLElement, clientX: number): BarSegment | null => {
    const segments = layout.bars[bar].segments;
    if (segments.length === 0) return null;
    const rect = track.getBoundingClientRect();
    if (!(rect.width > 0)) return segments[0];
    const v = layout.min + ((clientX - rect.left) / rect.width) * span;
    let best = segments[0];
    let bestGap = Infinity;
    for (const seg of segments) {
      const gap = v < seg.from ? seg.from - v : v > seg.to ? v - seg.to : 0;
      if (gap < bestGap) { best = seg; bestGap = gap; }
    }
    return best;
  };
  const point = (bar: number) => (e: MouseEvent) => {
    const seg = segmentAt(bar, e.currentTarget as HTMLElement, e.clientX);
    if (seg) setActive(a => (a && a.bar === bar && a.series === seg.series ? a : { series: seg.series, bar }));
  };
  /** A click or tap holds the segment; on the one already held, it lets go. */
  const hold = (bar: number) => (e: MouseEvent) => {
    const seg = segmentAt(bar, e.currentTarget as HTMLElement, e.clientX);
    if (seg) setActive(a => (a && a.held && a.bar === bar && a.series === seg.series ? null : { series: seg.series, bar, held: true }));
  };

  const readout = (() => {
    if (!active) return null;
    const s = shown[active.series];
    if (!s) return null;
    if (active.bar === null) {
      const values = data.series[active.series].values.filter((v): v is number => typeof v === 'number');
      const sum = values.reduce((a, b) => a + b, 0);
      return { fill: s.fill, value: formatChartValue(sum), what: `${s.name}, all bars` };
    }
    const bar = layout.bars[active.bar];
    const seg = bar.segments.find(g => g.series === active.series);
    if (!seg) return null;
    // A share only means something when the bar is one whole: no negative parts.
    const whole = bar.total !== null && bar.total > 0 && bar.segments.every(g => g.value > 0);
    const share = whole ? ` · ${Math.round((seg.value / bar.total!) * 100)}% of ${formatChartValue(bar.total!)}` : '';
    return { fill: s.fill, value: formatChartValue(seg.value), what: `${s.name} · ${labels[active.bar]}${share}` };
  })();

  return (
    <div className="dg-chart" data-testid="chart">
      {/* Fixed height, so the bars do not jump when it fills. */}
      <div className="dg-chart-readout" data-testid="chart-readout" aria-live="polite">
        {readout ? (
          <>
            <span className="dg-chart-swatch" style={{ '--seg': readout.fill } as any} aria-hidden="true" />
            <strong>{readout.value}</strong>
            <span className="dg-chart-readout-what">{readout.what}</span>
          </>
        ) : (
          <span className="dg-chart-readout-what">Point at or tap a bar for its values</span>
        )}
      </div>

      <div
        className="dg-chart-plot"
        role="img"
        aria-label={`Stacked bar chart of ${labels.length} bars and ${shown.length} series. The values are in the table below.`}
        onMouseLeave={() => setActive(a => (a && a.bar !== null && !a.held ? null : a))}
      >
        <div />
        <div />
        <div className="dg-chart-total dg-chart-total-head" aria-hidden="true">Total</div>
        {layout.bars.map((bar, b) => (
          <Fragment key={b}>
            <div className="dg-chart-label" title={labels[b]}>{labels[b]}</div>
            <div
              className="dg-chart-track"
              data-testid="chart-track"
              data-bar={b}
              onMouseMove={point(b)}
              onClick={hold(b)}
            >
              {layout.ticks.map(t => (
                <span key={t} className={'dg-chart-grid' + (t === 0 ? ' zero' : '')} style={{ left: `${pct(t)}%` }} />
              ))}
              {bar.segments.map((seg, i) => {
                const dim = active !== null && (active.series !== seg.series || (active.bar !== null && active.bar !== b));
                // The data-end is rounded, the end on the zero line square.
                const outer = seg.value > 0
                  ? !bar.segments.some((g, j) => j > i && g.value > 0)
                  : !bar.segments.some((g, j) => j > i && g.value < 0);
                return (
                  <span
                    key={seg.series}
                    className={'dg-chart-seg' + (dim ? ' dim' : '') + (outer ? (seg.value > 0 ? ' end-right' : ' end-left') : '')}
                    data-testid="chart-seg"
                    data-bar={b}
                    data-series={seg.series}
                    style={{
                      left: `${pct(seg.from)}%`,
                      width: `${pct(seg.to) - pct(seg.from)}%`,
                      '--seg': shown[seg.series].fill,
                    } as any}
                  />
                );
              })}
            </div>
            <div className="dg-chart-total" data-testid="chart-total">
              {bar.total === null ? '' : formatChartValue(bar.total)}
            </div>
          </Fragment>
        ))}
        <div />
        <div className="dg-chart-axis" aria-hidden="true">
          {layout.ticks.map(t => (
            <span key={t} style={{ left: `${pct(t)}%` }}>{formatAxisTick(t, Math.max(layout.max, -layout.min))}</span>
          ))}
        </div>
        <div />
      </div>

      <ul className="dg-chart-legend" data-testid="chart-legend">
        {shown.map((s, i) => {
          const on = active?.series === i && active.bar === null;
          return (
            <li key={i}>
              <button
                type="button"
                className={'dg-chart-legend-item' + (on ? ' on' : '')}
                data-testid="chart-legend-item"
                aria-pressed={on}
                onClick={() => setActive(on ? null : { series: i, bar: null })}
              >
                <span className="dg-chart-swatch" style={{ '--seg': s.fill } as any} aria-hidden="true" />
                {s.name}
              </button>
            </li>
          );
        })}
      </ul>

      <details className="dg-chart-table" data-testid="chart-table">
        <summary>Values as a table</summary>
        <div className="dg-chart-table-scroll">
          <table>
            <thead>
              <tr>
                <td />
                {labels.map((l, b) => <th key={b} scope="col">{l}</th>)}
              </tr>
            </thead>
            <tbody>
              {data.series.map((s, i) => (
                <tr key={i}>
                  <th scope="row">
                    <span className="dg-chart-swatch" style={{ '--seg': shown[i].fill } as any} aria-hidden="true" />
                    {shown[i].name}
                  </th>
                  {labels.map((_, b) => <td key={b}>{typeof s.values[b] === 'number' ? formatChartValue(s.values[b]!) : ''}</td>)}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                {layout.bars.map((bar, b) => <td key={b}>{bar.total === null ? '' : formatChartValue(bar.total)}</td>)}
              </tr>
            </tfoot>
          </table>
        </div>
      </details>
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import * as api from '../api';
import type { Stats as StatsData } from '../types';

export default function Stats() {
  const [stats, setStats] = useState<StatsData | null>(null);

  useEffect(() => {
    api.getStats().then(setStats).catch(() => {});
  }, []);

  if (!stats) return <div className="page"><div className="lookup-status">Loading…</div></div>;

  return (
    <div className="page">
      <div className="page-header"><h2>Stats</h2></div>

      <div className="stat-tiles">
        <div className="stat-tile">
          <div className="stat-value">{stats.streak_days}<span className="stat-unit">d</span></div>
          <div className="stat-label">Daily streak</div>
        </div>
        <div className="stat-tile">
          <div className="stat-value">{stats.due_now}</div>
          <div className="stat-label">Due now</div>
        </div>
        <div className="stat-tile">
          <div className="stat-value">{stats.learned_this_month}</div>
          <div className="stat-label">Learned this month</div>
        </div>
        <div className="stat-tile">
          <div className="stat-value">{stats.learned_this_year}</div>
          <div className="stat-label">Learned this year</div>
        </div>
        <div className="stat-tile">
          <div className="stat-value">{stats.learned_all_time}</div>
          <div className="stat-label">Learned all-time</div>
        </div>
        <div className="stat-tile">
          <div className="stat-value">{stats.total_cards}</div>
          <div className="stat-label">Total cards</div>
        </div>
      </div>

      <section className="chart-section">
        <h4>Reviews per day — last 30 days</h4>
        <ReviewsChart data={stats.reviews_per_day} />
      </section>
    </div>
  );
}

function ReviewsChart({ data }: { data: { date: string; count: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);

  // Fill the full 30-day window so gaps read as zero days, not missing bars.
  const days = useMemo(() => {
    const map = new Map(data.map((d) => [d.date, d.count]));
    const out: { date: string; count: number }[] = [];
    const today = new Date();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      out.push({ date: key, count: map.get(key) ?? 0 });
    }
    return out;
  }, [data]);

  const W = 640;
  const H = 160;
  const PAD_BOTTOM = 22;
  const PAD_TOP = 14;
  const max = Math.max(4, ...days.map((d) => d.count));
  const barW = W / days.length;
  const innerBar = Math.max(2, barW - 2); // 2px surface gap between bars

  const plotH = H - PAD_BOTTOM - PAD_TOP;
  const y = (v: number) => H - PAD_BOTTOM - (v / max) * plotH;

  const gridLines = [Math.round(max / 2), max];

  if (days.every((d) => d.count === 0)) {
    return <div className="empty-state">No reviews yet — finish a study session and the history shows up here.</div>;
  }

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="reviews-chart" role="img" aria-label="Bar chart of reviews per day over the last 30 days">
        {gridLines.map((v) => (
          <g key={v}>
            <line x1={0} x2={W} y1={y(v)} y2={y(v)} className="grid-line" />
            <text x={W - 2} y={y(v) - 3} className="axis-label" textAnchor="end">{v}</text>
          </g>
        ))}
        <line x1={0} x2={W} y1={H - PAD_BOTTOM} y2={H - PAD_BOTTOM} className="axis-line" />
        {days.map((d, i) => {
          const bh = d.count === 0 ? 0 : Math.max(2, (d.count / max) * plotH);
          return (
            <g key={d.date}
               onMouseEnter={() => setHover(i)}
               onMouseLeave={() => setHover(null)}>
              {/* generous hit target */}
              <rect x={i * barW} y={PAD_TOP} width={barW} height={H - PAD_BOTTOM - PAD_TOP} fill="transparent" />
              {d.count > 0 && (
                <rect
                  x={i * barW + (barW - innerBar) / 2}
                  y={H - PAD_BOTTOM - bh}
                  width={innerBar}
                  height={bh}
                  rx={2}
                  className={`bar ${hover === i ? 'hovered' : ''}`}
                />
              )}
            </g>
          );
        })}
        {/* x labels: first, middle, last */}
        {[0, 15, 29].map((i) => (
          <text key={i} x={i * barW + barW / 2} y={H - 6} className="axis-label" textAnchor="middle">
            {days[i].date.slice(5)}
          </text>
        ))}
      </svg>
      <div className="chart-tooltip-line">
        {hover !== null
          ? `${days[hover].date} — ${days[hover].count} review${days[hover].count === 1 ? '' : 's'}`
          : ' '}
      </div>
    </div>
  );
}

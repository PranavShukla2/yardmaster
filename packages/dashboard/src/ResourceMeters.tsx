import type { Budgets } from "@yardmaster/core";
import { metersOf, NEAR_CAP, type ResourceSample } from "./resources.js";

/**
 * A running task's memory, CPU and disk against its caps: native <meter>s, each labelled and
 * with its reading in words beside it, so the colour is never the only signal.
 */
export function ResourceMeters(props: { sample: ResourceSample | undefined; budgets: Budgets }) {
  const meters = props.sample ? metersOf(props.sample, props.budgets) : [];
  if (meters.length === 0) return null;
  return (
    <ul className="meters">
      {meters.map((m) => (
        <li key={m.label}>
          <span className="meter-label">{m.label}</span>
          <meter
            aria-label={m.label}
            aria-valuetext={m.text}
            min={0}
            max={m.max}
            value={Math.min(m.value, m.max)}
            low={m.max / 2}
            high={m.max * NEAR_CAP}
            optimum={0}
          />
          <span className="meter-text">{m.text}</span>
        </li>
      ))}
    </ul>
  );
}

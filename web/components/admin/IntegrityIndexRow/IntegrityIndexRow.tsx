import type { IndexHealthEntry } from "../../../lib/dmoz-client.ts";
import TypedConfirmForm from "../../../islands/TypedConfirmForm.tsx";
import {
  CONFIRM_FIELD,
  driftLabel,
  MAINTENANCE_COST,
  rebuildPhrase,
} from "../../../lib/integrity-actions.ts";
import RowActions from "../RowActions/RowActions.tsx";

interface Props {
  idx: IndexHealthEntry;
  verified: boolean;
}

const WARN_DRIFT_BP = 1000;

function DriftDot(
  { driftBp, verified }: { driftBp: number; verified: boolean },
) {
  if (!verified) return <span class="muted">not verified</span>;
  if (driftBp === 0) return <span class="status-dot">clean</span>;

  const tone = driftBp <= WARN_DRIFT_BP ? "warn" : "pending";

  return <span class={`status-dot ${tone}`}>{driftLabel(driftBp)}</span>;
}

function RebuildButton({ name }: { name: string }) {
  return (
    <TypedConfirmForm
      title={`Rebuild ${name}?`}
      warning={MAINTENANCE_COST}
      confirmPhrase={rebuildPhrase(name)}
      confirmField={CONFIRM_FIELD}
      primaryLabel="Rebuild"
    >
      <input type="hidden" name="action" value="rebuild_index" />
      <input type="hidden" name="name" value={name} />
      <button type="submit" class="btn small ghost">Re-derive</button>
    </TypedConfirmForm>
  );
}

export default function IntegrityIndexRow({ idx, verified }: Props) {
  const canRebuild = idx.driftBp > 0 && idx.name !== "links_by_id";
  return (
    <tr key={idx.name}>
      <td>
        <strong>{idx.name}</strong>
      </td>
      <td>{idx.primaryCount.toLocaleString()}</td>
      <td>{idx.secondaryCount.toLocaleString()}</td>
      <td>
        <DriftDot driftBp={idx.driftBp} verified={verified} />
      </td>
      <td>
        <RowActions>
          {canRebuild
            ? <RebuildButton name={idx.name} />
            : <span class="muted">—</span>}
        </RowActions>
      </td>
    </tr>
  );
}

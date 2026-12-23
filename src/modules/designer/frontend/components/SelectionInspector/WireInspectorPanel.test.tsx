import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type {
  DesignerSchematicProjection,
  DesignerWire,
} from "../../../../../sdks";
import { WireInspectorPanel } from "./WireInspectorPanel";

const panel = (wire: Partial<DesignerWire>) =>
  renderToStaticMarkup(
    <WireInspectorPanel
      wire={{ id: "w", pointsNm: [], ...wire } as DesignerWire}
      projection={{ nets: [] } as unknown as DesignerSchematicProjection}
      dispatchCommand={async () => ({
        ok: true,
        revision: 1,
        createdEntityId: null,
      })}
      setError={() => {}}
    />,
  );

it("says why a wire is drawn in amber", () => {
  expect(panel({ routeStatus: "colliding" })).toContain("Shown in amber");
  expect(panel({})).not.toContain("amber");
});

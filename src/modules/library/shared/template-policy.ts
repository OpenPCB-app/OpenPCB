/**
 * Which parametric templates and options OpenPCB offers. The installed
 * rendering-core generator has variants that don't match the real part, so they
 * are left out of the form and refused by the server.
 */
import {
  PARAMETRIC_TEMPLATES,
  type ParametricTemplate,
  type ParamValues,
} from "../../../shared/rendering/parametric";

/** Options with only one usable value; the generator's default is that value. */
const HIDDEN_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "pin-header": ["mount", "orientation"],
};

/** Why this template can't be used with these parameters, or null. */
export function templateBlocker(
  templateId: string,
  params: ParamValues,
): string | null {
  if (templateId === "mounting-array")
    return "The mounting hole array isn't available: its unplated holes would be drilled as plated ones. Place holes on the board instead.";
  if (templateId !== "pin-header") return null;
  if (params.mount === "smd")
    return "Surface-mount pin headers aren't available: the generated pads don't match real parts. Import or draw the footprint instead.";
  // The generator swaps x and y, which mirrors the pin rows. One row can't tell.
  if (params.orientation === "horizontal" && Number(params.rows) > 1)
    return "Horizontal pin headers with more than one row aren't available: odd and even pins would be swapped. Use the vertical header.";
  return null;
}

/** The templates of the form, without the options that can't be used. */
export const OFFERED_TEMPLATES: readonly ParametricTemplate[] =
  PARAMETRIC_TEMPLATES.filter(
    (template) => templateBlocker(template.id, {}) === null,
  ).map((template) => ({
    ...template,
    schema: {
      fields: template.schema.fields.filter(
        (field) => !HIDDEN_FIELDS[template.id]?.includes(field.key),
      ),
    },
  }));

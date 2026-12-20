import { Input } from "@fluentui/react-components";
import { type Control, type FieldPathByValue, type FieldValues, useController } from "react-hook-form";
import { FormField } from "../../ui";

type Props<T extends FieldValues, Output> = {
  control: Control<T, unknown, Output>;
  name: FieldPathByValue<T, number | undefined>;
  label: string;
  min: number;
  max: number;
  disabled: boolean;
};

export function NumberField<T extends FieldValues, Output>({
  control,
  name,
  label,
  min,
  max,
  disabled,
}: Props<T, Output>) {
  const { field, fieldState } = useController({ control, name });
  return (
    <FormField
      label={label}
      required
      hint={`${min.toLocaleString()}–${max.toLocaleString()}`}
      error={fieldState.error?.message}
    >
      <Input
        {...field}
        type="number"
        min={min}
        max={max}
        disabled={disabled}
        value={Number.isFinite(field.value) ? String(field.value) : ""}
        onChange={(event) => field.onChange(event.target.valueAsNumber)}
      />
    </FormField>
  );
}

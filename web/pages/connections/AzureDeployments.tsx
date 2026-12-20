import { Button, Checkbox, Input, makeStyles, Select, tokens } from "@fluentui/react-components";
import { AddRegular, DeleteRegular } from "@fluentui/react-icons";
import { Controller, useFieldArray } from "react-hook-form";
import { azureApiMode, reasoning } from "../../../shared/index.js";
import { ErrorState, FormField, Panel, useUiStyles } from "../../ui";
import { azureModes, deployment, type EditorForm } from "./config";

const useStyles = makeStyles({
  rates: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 10rem), 1fr))",
    gap: tokens.spacingHorizontalM,
  },
  efforts: { border: "none", padding: 0, margin: 0, minWidth: 0 },
});

const optionalNumber = (value: string) => (value === "" || value == null ? undefined : Number(value));

export function AzureDeployments({ form }: { form: EditorForm }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const { control, register, formState } = form;
  const errors = formState.errors.config;
  const chatOnly = form.watch("config.apiMode") === "chat-only";
  const { fields, append, remove } = useFieldArray({
    control,
    name: "config.deployments",
    keyName: "rowKey",
  });

  return (
    <>
      <Controller
        name="config.apiMode"
        control={control}
        render={({ field }) => (
          <FormField
            label="API mode"
            hint="Automatic chooses by deployment name. Azure Web IQ requires a tool-enabled Responses deployment."
            error={errors?.apiMode?.message}
          >
            <Select {...field} value={field.value ?? "chat-completions"}>
              {azureApiMode.options.map((mode) => (
                <option key={mode} value={mode}>
                  {azureModes[mode]}
                </option>
              ))}
            </Select>
          </FormField>
        )}
      />
      <FormField
        label="API version"
        hint="Use v1, preview or a dated version such as YYYY-MM-DD-preview. Responses always uses v1."
        error={errors?.apiVersion?.message}
      >
        <Input
          {...register("config.apiVersion", { setValueAs: (value) => value || undefined })}
          defaultValue={form.getValues("config.apiVersion")}
          placeholder="v1"
          maxLength={50}
        />
      </FormField>
      <div className={ui.muted}>
        Enter each Azure deployment alias and only the capabilities it supports. Discovery checks resource
        access, not individual deployments. Leave unknown token limits and costs blank.
      </div>
      {errors?.deployments?.message && <ErrorState error={new Error(errors.deployments.message)} />}
      {fields.map((item, index) => {
        const path = `config.deployments.${index}` as const;
        const error = errors?.deployments?.[index];
        return (
          <Panel
            key={item.rowKey}
            title={`Deployment ${index + 1}`}
            actions={
              fields.length > 1 && (
                <Button
                  type="button"
                  appearance="subtle"
                  aria-label={`Remove deployment ${index + 1}`}
                  icon={<DeleteRegular />}
                  onClick={() => remove(index)}
                />
              )
            }
          >
            <FormField label="Deployment name" required error={error?.id?.message}>
              <Input {...register(`${path}.id`)} defaultValue={item.id} maxLength={120} />
            </FormField>
            <div className={ui.row}>
              {(["tools", "structured"] as const).map((name) => (
                <Controller
                  key={name}
                  control={control}
                  name={`${path}.${name}`}
                  render={({ field }) => (
                    <Checkbox
                      label={name === "tools" ? "Tool calling" : "Structured output"}
                      disabled={name === "tools" && chatOnly}
                      checked={field.value === true && (name !== "tools" || !chatOnly)}
                      onChange={(_, data) => field.onChange(data.checked === true)}
                    />
                  )}
                />
              ))}
            </div>
            <Controller
              control={control}
              name={`${path}.reasoning`}
              render={({ field }) => {
                const selected = field.value ?? [];
                return (
                  <fieldset className={styles.efforts}>
                    <legend>Supported reasoning efforts</legend>
                    <div className={ui.row}>
                      {reasoning.options.map((effort) => (
                        <Checkbox
                          key={effort}
                          label={effort}
                          checked={selected.includes(effort)}
                          onChange={(_, data) =>
                            field.onChange(
                              data.checked
                                ? [...selected, effort]
                                : selected.filter((item) => item !== effort),
                            )
                          }
                        />
                      ))}
                    </div>
                  </fieldset>
                );
              }}
            />
            <div className={styles.rates}>
              <FormField label="Max output tokens" error={error?.maxTokens?.message}>
                <Input
                  type="number"
                  min={1}
                  defaultValue={item.maxTokens?.toString()}
                  {...register(`${path}.maxTokens`, { setValueAs: optionalNumber })}
                />
              </FormField>
              <FormField label="Input cost per million" error={error?.inputCostPerMillion?.message}>
                <Input
                  type="number"
                  min={0}
                  step="any"
                  defaultValue={item.inputCostPerMillion?.toString()}
                  {...register(`${path}.inputCostPerMillion`, { setValueAs: optionalNumber })}
                />
              </FormField>
              <FormField label="Output cost per million" error={error?.outputCostPerMillion?.message}>
                <Input
                  type="number"
                  min={0}
                  step="any"
                  defaultValue={item.outputCostPerMillion?.toString()}
                  {...register(`${path}.outputCostPerMillion`, { setValueAs: optionalNumber })}
                />
              </FormField>
            </div>
          </Panel>
        );
      })}
      <div>
        <Button
          type="button"
          icon={<AddRegular />}
          disabled={fields.length >= 100}
          onClick={() => append(deployment())}
        >
          Add deployment
        </Button>
      </div>
    </>
  );
}

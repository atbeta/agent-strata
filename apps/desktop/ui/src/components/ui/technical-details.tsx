import { t } from "@/i18n";

export function TechnicalDetails(props: { text: string }) {
  return (
    <details class="mt-1 text-2xs text-muted-foreground">
      <summary class="cursor-pointer">{t("error.details")}</summary>
      <pre class="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono select-text">{props.text}</pre>
    </details>
  );
}

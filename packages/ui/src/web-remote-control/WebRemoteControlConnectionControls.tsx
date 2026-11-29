import { useState } from "react";
import type { WebRemoteControlConnection, WebRemoteControlConnectionMode } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function WebRemoteControlConnectionControls({
  mode,
  hasQr,
  loading,
  selectingRelay,
  showRelayForm,
  onCancelRelayEdit,
  onEditRelay,
  onConnection,
}: {
  mode: WebRemoteControlConnectionMode;
  hasQr: boolean;
  loading: boolean;
  selectingRelay: boolean;
  showRelayForm: boolean;
  onCancelRelayEdit(): void;
  onEditRelay(): void;
  onConnection(connection: WebRemoteControlConnection): Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const [relayOrigin, setRelayOrigin] = useState("");
  const [relayKey, setRelayKey] = useState("");
  return (
    <fieldset className="mt-4 space-y-2" disabled={loading}>
      <legend className="mb-2 text-ui-base font-medium">
        {intl.formatMessage({ id: "webRemoteControl.connection.title" })}
      </legend>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant={selectingRelay ? "outline" : "secondary"}
          aria-pressed={!selectingRelay}
          data-testid="web-remote-control-mode-lan"
          onClick={() => {
            onCancelRelayEdit();
            setRelayKey("");
            if (mode === "relay" || !hasQr) void onConnection({ mode: "lan" });
          }}
        >
          {intl.formatMessage({ id: "webRemoteControl.connection.lan" })}
        </Button>
        <Button
          type="button"
          variant={selectingRelay ? "secondary" : "outline"}
          aria-pressed={selectingRelay}
          data-testid="web-remote-control-mode-relay"
          onClick={onEditRelay}
        >
          {intl.formatMessage({ id: "webRemoteControl.connection.relay" })}
        </Button>
      </div>
      {!selectingRelay ? (
        <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle">
          <p>{intl.formatMessage({ id: "webRemoteControl.connection.lanHint" })}</p>
          {hasQr ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void onConnection({ mode: "lan" })}
            >
              {intl.formatMessage({ id: "webRemoteControl.connection.newQr" })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {showRelayForm ? (
        <form
          className="space-y-2"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            setRelayKey("");
            void onConnection({
              mode: "relay",
              origin: relayOrigin,
              deviceKey: relayKey,
            });
          }}
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-ui-sm">
              <span>{intl.formatMessage({ id: "webRemoteControl.connection.origin" })}</span>
              <Input
                value={relayOrigin}
                onChange={(event) => setRelayOrigin(event.target.value)}
                placeholder="https://relay.example.com"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                data-testid="web-remote-control-relay-origin"
              />
            </label>
            <label className="space-y-1 text-ui-sm">
              <span>{intl.formatMessage({ id: "webRemoteControl.connection.deviceKey" })}</span>
              <Input
                type="password"
                value={relayKey}
                onChange={(event) => setRelayKey(event.target.value)}
                autoComplete="new-password"
                maxLength={128}
                data-testid="web-remote-control-relay-key"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" data-testid="web-remote-control-relay-connect">
              {intl.formatMessage({ id: "webRemoteControl.connection.connect" })}
            </Button>
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "webRemoteControl.connection.relayHint" })}
            </p>
          </div>
        </form>
      ) : null}
    </fieldset>
  );
}

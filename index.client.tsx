import { type PluginClientContext, useComposer } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";

type Mode = "direct" | "wave";

function TeamworkModeControl() {
  const composer = useComposer();
  const mode: Mode = composer.agent.metadata["teamwork.mode"] === "wave" ? "wave" : "direct";
  const locked = composer.context === "agent";
  return (
    <Select<Mode>
      title="Teamwork"
      icon="Layers"
      value={mode}
      disabled={locked}
      options={[
        { value: "direct", label: "Direct", description: "Work directly in this tab" },
        { value: "wave", label: "Wave Orchestrator", description: "@zeno · Waves, sub-leads & peer cross-talk" },
      ]}
      onValueChange={({ value }) => {
        if (locked) return;
        return composer.setMetadata({ "teamwork.mode": value === "wave" ? "wave" : null });
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addComposerItem({ id: "teamwork-profile", Component: TeamworkModeControl });
}

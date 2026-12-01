import type { PluginConfig } from "../config"

export interface CommandEntry {
    template: string
    description?: string
}

export function registerV1Commands(
    opencodeConfig: { command?: Record<string, CommandEntry> },
    config: Pick<PluginConfig, "commands" | "compress">,
): void {
    if (!config.commands.enabled) {
        return
    }

    opencodeConfig.command ??= {}
    opencodeConfig.command["dcp"] = {
        template: "",
        description:
            "DCP context management: /dcp stats, /dcp context, /dcp sweep, /dcp manual, /dcp decompress, /dcp recompress",
    }

    if (config.compress.permission !== "deny") {
        opencodeConfig.command["dcp-compress"] = {
            template: "",
            description: "Trigger DCP manual compression with: /dcp-compress [focus]",
        }
    }
}

# Applied with nix-pai's own flake inputs (see flake.nix importApply) so that
# consumers importing flakeModules.default don't need to redeclare our inputs.
{inputs}: {...}: let
  localsrc = ../.;
in {
  imports = [./options.nix];
  # Define system-dependent outputs based on the option
  config = {
    perSystem = {
      lib,
      config,
      pkgs,
      ...
    }: let
      perSystemConfig = config;

      # Fix jeepney build failure on macOS: jeepney's installCheck requires dbus-daemon
      # which isn't available on Darwin. Also filter jeepney.io.trio from pythonImportsCheck
      # since it needs the `outcome` package (a trio dependency not present).
      darwinFixesOverlay = final: prev:
        lib.optionalAttrs prev.stdenv.hostPlatform.isDarwin {
          pythonPackagesExtensions =
            prev.pythonPackagesExtensions
            ++ [
              (pfinal: pprev: {
                jeepney = pprev.jeepney.overrideAttrs (old: {
                  doInstallCheck = false;
                  pythonImportsCheck =
                    builtins.filter (m: m != "jeepney.io.trio")
                    (old.pythonImportsCheck or []);
                });
              })
            ];
        };

      # Apply Darwin fixes overlay (no-op on Linux since gated by isDarwin)
      fixedPkgs = pkgs.appendOverlays [darwinFixesOverlay];

      # Generate settings.json content from merged settings
      settingsJsonContent = builtins.toJSON (lib.filterAttrsRecursive (name: value: value != null) perSystemConfig.pai.claudeSettings);

      # Generate mcp.json content from mcpServers option
      # Filter out null values from each server config to keep JSON clean
      cleanMcpServer = server:
        lib.filterAttrs (name: value: value != null && value != {}) server;
      mcpJsonContent = builtins.toJSON {
        mcpServers = lib.mapAttrs (name: server: cleanMcpServer server) perSystemConfig.pai.mcpServers;
      };

      # Generate opencode config.json content from opencodeSettings option
      # Recursively filter out null values and empty attrs to keep JSON clean
      cleanAttrs = attrs:
        lib.filterAttrs (name: value: value != null && value != {}) (
          lib.mapAttrs (
            name: value:
              if builtins.isAttrs value
              then cleanAttrs value
              else value
          )
          attrs
        );
      cleanModel = model: cleanAttrs model;
      cleanProvider = provider:
        cleanAttrs (provider
          // {
            models = lib.mapAttrs (name: model: cleanModel model) (provider.models or {});
          });
      opencodeJsonContent = builtins.toJSON (
        {
          "$schema" = "https://opencode.ai/config.json";
          autoupdate = false;
        }
        // cleanAttrs (perSystemConfig.pai.opencodeSettings
          // {
            provider = lib.mapAttrs (name: provider: cleanProvider provider) (perSystemConfig.pai.opencodeSettings.provider or {});
          })
      );

      # Generate CCR config.json content from ccrSettings option
      ccrJsonContent = builtins.toJSON (
        lib.filterAttrsRecursive (name: value: value != null) perSystemConfig.pai.ccrSettings
      );
      ccrJsonFile = pkgs.writeText "ccr-config.json" ccrJsonContent;

      # Create JSON config files as derivations
      settingsJsonFile = pkgs.writeText "settings.json" settingsJsonContent;
      mcpJsonFile = pkgs.writeText "mcp.json" mcpJsonContent;
      opencodeJsonFile = pkgs.writeText "opencode-config.json" opencodeJsonContent;

      # AI usage journal runtime config, read by claude/hooks/ai-journal.js
      # (and the ai-journal CLI) from $out/claude/ai-journal.json.
      aiJournalCfg = perSystemConfig.pai.aiJournal;
      aiJournalJsonFile = pkgs.writeText "ai-journal.json" (builtins.toJSON {
        inherit (aiJournalCfg) dir localProviders equivalentRates contextWindows;
      });

      # Generate sandbox settings with bypass mode allowed
      sandboxSettingsJsonContent = builtins.toJSON (
        lib.filterAttrsRecursive (name: value: value != null) (
          perSystemConfig.pai.claudeSettings
          // {
            permissions =
              (perSystemConfig.pai.claudeSettings.permissions or {})
              // {
                disableBypassPermissionsMode = null; # Allow bypass in sandbox
                # Applied after module merge, so this clears ask rules from
                # extending configs too (ask rules prompt even in bypass mode,
                # which blocks autonomous sandbox runs). Deny rules still apply.
                # We assume things like "rm" are okay in this sandbox since the AI
                # is contained and can't damage other parts of the system.
                ask = [];
              };
          }
        )
      );
      sandboxSettingsJsonFile = pkgs.writeText "sandbox-settings.json" sandboxSettingsJsonContent;

      # Sandbox path/env lists, sourced by the sandbox wrapper. Paths are left
      # raw (~ stays literal) because expansion and symlink resolution must
      # happen at launch time on the user's machine.
      sandboxCfg = perSystemConfig.pai.sandboxYolo;
      sandboxEnvNames = builtins.attrNames sandboxCfg.envFromCommands;
      shellArray = name: values: "${name}=(${lib.concatMapStringsSep " " lib.escapeShellArg values})";
      sandboxConfigFile =
        lib.throwIfNot (lib.all (n: builtins.match "[A-Za-z_][A-Za-z0-9_]*" n != null) sandboxEnvNames)
        "pai.sandboxYolo.envFromCommands: names must be valid shell variable names, got: ${toString sandboxEnvNames}"
        (pkgs.writeText "sandbox-config.sh" ''
          ${shellArray "PAI_SANDBOX_RW_PATHS" sandboxCfg.additionalReadWritePaths}
          ${shellArray "PAI_SANDBOX_RO_PATHS" sandboxCfg.additionalReadOnlyPaths}
          ${shellArray "PAI_SANDBOX_DENY_PATHS" sandboxCfg.denyPaths}
          ${shellArray "PAI_SANDBOX_COPY_PATHS" sandboxCfg.copyFromHome}
          ${shellArray "PAI_SANDBOX_ENV_NAMES" sandboxEnvNames}
          ${shellArray "PAI_SANDBOX_ENV_CMDS" (map (n: sandboxCfg.envFromCommands.${n}) sandboxEnvNames)}
        '');

      # Import fabric module with necessary dependencies
      # Use fixedPkgs so yt-dlp's jeepney dependency builds on macOS
      fabricWrapped = import ./fabric.nix {
        pkgs = fixedPkgs;
        inherit lib secretLookup perSystemConfig;
      };

      # Fabric patterns derivation (only built if patterns are included)
      fabricPatterns =
        if perSystemConfig.pai.fabric.includePatterns
        then
          import ./fabric-patterns.nix {
            inherit pkgs lib;
            patternsSource =
              if perSystemConfig.pai.fabric.patternsSource != null
              then perSystemConfig.pai.fabric.patternsSource
              else "${inputs.fabric}/data/patterns";
          }
        else null;

      # The fabric skill is useless with neither the CLI nor bundled patterns
      fabricSkillEnabled = perSystemConfig.pai.fabric.enable || perSystemConfig.pai.fabric.includePatterns;

      # hiddenPackages are made available only to the ai assistant and not generally
      hiddenPackages = with pkgs;
        [
          bun
          jq
          curl # Required for wrapper script health checks
          nodejs # Required for hooks - Node.js runs nix store files instantly while bun has ~5s delay
          rust-analyzer # lsp for rust
          pyright # lsp for python
          #nixd # lsp for nix -- not yet supported
          typescript-language-server # lsp for js/ts
          #svelte-language-server # lsp for svelte not supported yet
          svelte-language-server # lsp for svelte not supported yet
          lua-language-server # lsp for lua
        ]
        ++ perSystemConfig.pai.extraPackages
        # sourcekit-lsp (swift) is Darwin-only: on x86_64-linux it pulls in a
        # from-source swift build that fails (vendored clang-16 rejects
        # -mtls-dialect=gnu2 from the newer stdenv). Swift dev happens on macOS.
        ++ lib.optionals stdenv.hostPlatform.isDarwin [sourcekit-lsp] # lsp for swift and c-based languages
        ++ lib.optionals stdenv.hostPlatform.isLinux [libsecret] # libsecret provides secret-tool on linux
        ++ lib.optionals (stdenv.hostPlatform.isLinux && perSystemConfig.pai.sandboxYolo.enable) [bubblewrap];

      localPath = pkgs.lib.makeBinPath hiddenPackages;

      laya = pkgs.callPackage ./laya.nix {
        layaSrc = inputs.laya;
        mcpSrc = inputs.mcp-python-sdk;
      };

      gsdSrcInfo = inputs.get-shit-done;
      get-shit-done = pkgs.callPackage ./get-shit-done.nix {
        src = gsdSrcInfo;
        version =
          if gsdSrcInfo ? shortRev
          then "unstable-${gsdSrcInfo.shortRev}"
          else "unstable";
      };

      # corePackages are made available to anyone who has installed this pai
      corePackages =
        [
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.claude-code
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.ccstatusline
          #inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.openskills
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.agent-browser
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.spec-kit
          get-shit-done
        ]
        ++ lib.optionals perSystemConfig.pai.automaticPrivacy [
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.claude-code-router
        ]
        ++ lib.optionals perSystemConfig.pai.otherTools.enableCodex [
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.codex
        ]
        ++ lib.optionals perSystemConfig.pai.fabric.enable [fabricWrapped.package]
        ++ lib.optionals perSystemConfig.pai.otherTools.enableGemini [
          (inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.gemini-cli.override {
            nodejs = pkgs.nodejs_22;
            buildNpmPackage = pkgs.buildNpmPackage.override {nodejs = pkgs.nodejs_22;};
          })
        ]
        ++ lib.optionals perSystemConfig.pai.otherTools.enableOpencode [
          inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.opencode
          #ollama
        ]
        ++ lib.optionals perSystemConfig.pai.otherTools.enableLaya [laya];

      binariesToWrap =
        ["claude"]
        ++ lib.optionals perSystemConfig.pai.otherTools.enableGemini ["gemini"]
        ++ lib.optionals perSystemConfig.pai.otherTools.enableCodex ["codex"];

      # list of secrets to populate into the environment
      secrets = binary:
        {
          #MCP_API_KEY = "mcpkey";
          OPENAI_API_KEY = "openaikey";
          GOOGLE_API_KEY = "geminikey";
          #OLLAMA_KEY = "ollamakey";
        }
        # // lib.optionalAttrs (binary != "claude") {
        #   ANTHROPIC_API_KEY = "anthropickey";
        # }
        // perSystemConfig.pai.extraSecrets;

      # function returning the command for fetching secrets
      # Security: secret names are quoted to prevent shell injection
      secretLookup = secretname:
        if pkgs.stdenv.hostPlatform.isLinux
        then ''$(secret-tool lookup api '${secretname}' 2>/dev/null | tr -d \"\n\")''
        else ''$(security find-generic-password -l '${secretname}' -g -w 2>/dev/null | tr -d \"\n\")'';

      # needs to be rw, so this fails: --set CODEX_HOME $out/codex \
      mkWrapSecret = binary: ''
        [ -e $out/bin/${binary} ] && makeWrapper $out/bin/${binary} $out/bin/${perSystemConfig.pai.commandName}-${binary} \
        ${lib.concatStringsSep " " (lib.mapAttrsToList (
          key: value: ''--run 'export ${key}="${secretLookup value}"' ''
        ) (secrets binary))} \
          --prefix PATH : "$out/bin:${localPath}" \
          --set-default CODEX_OSS_BASE_URL "${perSystemConfig.pai.ollamaServer}/v1" \
          --set-default GEMINI_CLI_SYSTEM_DEFAULTS_PATH $out/gemini/settings-defaults.json \
          --set CODEX_MANAGED_CONFIG_PATH $out/codex/managed_config.toml \
          --set-default OLLAMA_HOST "${perSystemConfig.pai.ollamaServer}" \
          --set-default OLLAMA_API_URL "${perSystemConfig.pai.ollamaServer}"
      '';

      envPathBase = pkgs.lib.makeBinPath (with pkgs;
        [
          gawk
          coreutils
          jq
          bun
          curl
        ]
        ++ hiddenPackages);

      pai = pkgs.stdenvNoCC.mkDerivation {
        # runCommand perSystemConfig.pai.commandName {
        name = perSystemConfig.pai.commandName;
        pname = perSystemConfig.pai.commandName;
        src = localsrc;
        # preferLocalBuild = true;
        # allowSubstitutes = false;
        buildInputs = corePackages ++ hiddenPackages;
        nativeBuildInputs = [
          #pkgs.makeBinaryWrapper
          pkgs.makeWrapper
          pkgs.gawk
          pkgs.rsync
          pkgs.parallel
        ];
        meta.mainProgram = perSystemConfig.pai.commandName;
        postFixup = ''
          ###########################################
          # SECTION 8: Wrap binaries with secrets
          ###########################################
          ${lib.concatStringsSep "\n" (lib.map mkWrapSecret binariesToWrap)}
        '';

        installPhase = ''
          ###########################################
          # SECTION 1: Link all core packages to $out/bin
          ###########################################
          mkdir -p $out/bin
          ${lib.strings.concatMapStrings (x: "ln -s ${x}/bin/* $out/bin/\n") corePackages}

          ###########################################
          # SECTION 2: Generate claude-code-router config (if enabled)
          ###########################################
          ${lib.optionalString perSystemConfig.pai.automaticPrivacy ''
            # CCR expects config at ~/.claude-code-router/config.json
            # We set HOME=$out at runtime, so put config at $out/.claude-code-router/
            # Also create plugins and logs dirs that CCR tries to create at startup
            mkdir -p $out/.claude-code-router/plugins
            mkdir -p $out/.claude-code-router/logs
            touch $out/.claude.json  # CCR expects this file to exist
            cp ${ccrJsonFile} $out/.claude-code-router/config.json
            chmod u+w $out/.claude-code-router/config.json
            cp "${localsrc}/modules/strip-thinking.js" $out/.claude-code-router/plugins/strip-thinking.js
          ''}

          ###########################################
          # SECTION 3: Create main command wrapper script
          ###########################################
          cp "${localsrc}/modules/claude-wrapper.sh" $out/bin/${perSystemConfig.pai.commandName}
          chmod +x $out/bin/${perSystemConfig.pai.commandName}

          # Fleet CLI: summarize running Claude instances (terminal + sketchybar).
          ${lib.optionalString perSystemConfig.pai.fleet.enable ''
            cp "${localsrc}/modules/fleet-cli.sh" $out/bin/pai-fleet
            chmod +x $out/bin/pai-fleet
          ''}

          ###########################################
          # SECTION 4: Create opencode wrapper (if enabled)
          ###########################################
          ${lib.optionalString (perSystemConfig.pai.otherTools.enableOpencode) ''
            makeWrapper "$out/bin/opencode" "$out/bin/${perSystemConfig.pai.commandName}-priv" \
                ${lib.concatStringsSep " " (lib.mapAttrsToList (
                key: value: ''--run 'export ${key}="${secretLookup value}"' ''
              )
              (secrets "opencode"))} \
                --set PAI_DIR "$out" \
                --set DA "${perSystemConfig.pai.assistantName}" \
                --set DA_COLOR "${perSystemConfig.pai.assistantColor}" \
                --set ENGINEER_NAME "${perSystemConfig.pai.userFullName}" \
                --set OPENCODE_CONFIG $out/opencode/config.json \
                --set OPENCODE_CONFIG_DIR $out/opencode \
                --prefix PATH : "$out/bin"
          ''}

          ###########################################
          # SECTION 4.5: Create sandbox-yolo wrapper (if enabled)
          ###########################################
          ${lib.optionalString perSystemConfig.pai.sandboxYolo.enable ''
            # Create sandbox directory
            mkdir -p $out/claude/sandbox

            # Copy Seatbelt profile for macOS
            cp "${localsrc}/modules/sandbox/macos.sbpl" $out/claude/sandbox/
            chmod u+w $out/claude/sandbox/macos.sbpl

            # User-configured paths/env for the sandbox (sourced by wrapper)
            cp ${sandboxConfigFile} $out/claude/sandbox/config.sh

            # Copy sandbox wrapper script
            cp "${localsrc}/modules/sandbox-yolo-wrapper.sh" $out/bin/${perSystemConfig.pai.commandName}-sandbox-yolo
            chmod +x $out/bin/${perSystemConfig.pai.commandName}-sandbox-yolo

            # Copy sandbox settings.json
            cp ${sandboxSettingsJsonFile} $out/claude/sandbox-settings.json
            chmod u+w $out/claude/sandbox-settings.json
          ''}

          ###########################################
          # SECTION 5: Copy config files and directories
          ###########################################
          # Copy in all the settings files, excluding fabric patterns (handled separately),
          # the fabric skill entirely when fabric is fully disabled,
          # and settings.json/mcp.json (generated from Nix options)
          # Use --chmod=u+w to ensure all files are writable (nix store sources are read-only)
          mkdir -p $out/claude
          rsync -a --chmod=u+w --exclude='skills/fabric/tools/patterns' ${lib.optionalString (!fabricSkillEnabled) "--exclude='skills/fabric'"} --exclude='settings.json' --exclude='mcp.json' "${localsrc}/claude/" "$out/claude/"

          # Ensure the fleet tracking hook is executable regardless of the
          # committed file mode (it is invoked directly as a hook command).
          ${lib.optionalString perSystemConfig.pai.fleet.enable ''
            [ -f $out/claude/hooks/fleet-track.sh ] && chmod +x $out/claude/hooks/fleet-track.sh
          ''}

          # AI usage journal: ship its config, or drop the hook + library
          # entirely when disabled so nothing is compiled or registered.
          ${
            if aiJournalCfg.enable
            then ''
              cp ${aiJournalJsonFile} $out/claude/ai-journal.json
              chmod u+w $out/claude/ai-journal.json
            ''
            else ''
              rm -f $out/claude/hooks/ai-journal.ts
              rm -rf $out/claude/hooks/lib/ai-journal
            ''
          }

          # Copy generated JSON config files from writeText derivations
          # Files need chmod u+w since nix store sources are read-only
          cp ${settingsJsonFile} $out/claude/settings.json
          chmod u+w $out/claude/settings.json
          cp ${mcpJsonFile} $out/claude/mcp.json
          chmod u+w $out/claude/mcp.json

          # Fabric patterns: copy from pre-built derivation if enabled
          ${lib.optionalString perSystemConfig.pai.fabric.includePatterns ''
            mkdir -p $out/claude/skills/fabric/tools
            cp -R ${fabricPatterns}/patterns $out/claude/skills/fabric/tools/
            cp ${fabricPatterns}/patterns-list.txt $out/claude/skills/fabric/.patterns-list.txt
          ''}

          # If patterns not included but the CLI is, create placeholder patterns list
          ${lib.optionalString (perSystemConfig.pai.fabric.enable && !perSystemConfig.pai.fabric.includePatterns) ''
            mkdir -p $out/claude/skills/fabric
            echo "Patterns not bundled. Use \`fabric -l\` to list available patterns, or \`fabric -p pattern_name\` to execute." > $out/claude/skills/fabric/.patterns-list.txt
          ''}

          ###########################################
          # SECTION 5.5: Copy user's extra files
          ###########################################
          # Copy caller-provided skills/hooks/agents/commands. This must run
          # before SECTION 6 (substitutions) and SECTION 7 (hook compilation)
          # so caller content gets the same @paiBasePath@/@assistantName@
          # treatment and TypeScript hooks are compiled to JavaScript.
          # chmod u+w is required because nix store sources are read-only.
          mkdir -p $out/claude/skills $out/claude/hooks $out/claude/agents $out/claude/commands
          ${lib.strings.concatMapStrings (x: "cp -R ${x}${
              if builtins.readFileType x == "directory"
              then "/*"
              else ""
            }  $out/claude/skills/\n")
            perSystemConfig.pai.extraSkills}
          ${lib.strings.concatMapStrings (x: "cp -R ${x}${
              if builtins.readFileType x == "directory"
              then "/*"
              else ""
            } $out/claude/hooks/\n")
            perSystemConfig.pai.extraHooks}
          ${lib.strings.concatMapStrings (x: "cp -R ${x}${
              if builtins.readFileType x == "directory"
              then "/*"
              else ""
            } $out/claude/agents/\n")
            perSystemConfig.pai.extraAgents}
          ${lib.strings.concatMapStrings (x: "cp -R ${x}${
              if builtins.readFileType x == "directory"
              then "/*"
              else ""
            } $out/claude/commands/\n")
            perSystemConfig.pai.extraCommands}
          chmod -R u+w $out/claude/skills $out/claude/hooks $out/claude/agents $out/claude/commands

          mkdir -p "$out/codex"
          cp  "${localsrc}/codex/managed_config.toml" "$out/codex"
          mkdir -p "$out/gemini"
          cp "${localsrc}/gemini/settings-defaults.json" "$out/gemini/"
          cp "${localsrc}/claude/skills/CORE/SKILL.md" "$out/gemini/GEMINI.md"
          chmod u+w "$out/gemini/GEMINI.md"
          cp -r "${localsrc}/.config" "$out/"

          # Create opencode directory structure and copy config from writeText derivation
          mkdir -p $out/opencode
          cp ${opencodeJsonFile} $out/opencode/config.json
          chmod u+w $out/opencode/config.json

          # AI usage journal opencode plugin: on session idle it spawns
          # `ai-journal sync-opencode` detached. opencode loads plugins from
          # $OPENCODE_CONFIG_DIR/plugins (set by the -priv wrapper).
          ${lib.optionalString aiJournalCfg.enable ''
            mkdir -p $out/opencode/plugins
            cp "${localsrc}/opencode/plugin/ai-journal.js" $out/opencode/plugins/ai-journal.js
            chmod u+w $out/opencode/plugins/ai-journal.js
            substituteInPlace $out/opencode/plugins/ai-journal.js \
                --replace-quiet @paiBasePath@ "$out"
          ''}

          # Link agents and skills from claude to opencode
          ln -s $out/claude/agents $out/opencode/agent
          ln -s $out/claude/skills $out/opencode/skills
          ln -s $out/claude/skills $out/codex/skills

          # Generate markdown describing all skills for gemini
          echo -e "\n\n## Skills\n\nYou have access to a number of skills files, which contain prompts and instructions to help you in achieving your and in using tools. Please read each skill description below carefully and read the associated file when it is relevant to your task.\n\n" >> $out/gemini/GEMINI.md

          SKILLS_DIR="$out/claude/skills"
          find "$out/claude/skills" -name "SKILL.md" -type f | sort | while read -r skill_file; do
            # Get relative path from skills directory
            rel_path="''${skill_file#$SKILLS_DIR/}"

            # Extract name/description from YAML frontmatter and emit the markdown
            # bullet directly. awk never produces shell code, so frontmatter text
            # (backticks, $(...), quotes) is never interpreted -- no eval, no
            # escaping. $out/$rel_path cross in as awk vars, not as content.
            awk -v out="$out" -v rel_path="$rel_path" '
                BEGIN {
                    in_frontmatter = 0
                    name = ""
                    description = ""
                    reading_desc = 0
                }
                /^---$/ {
                    in_frontmatter++
                    next
                }
                in_frontmatter == 1 {
                    if ($1 == "name:") {
                        name = substr($0, 6)
                        gsub(/^[ \t]+|[ \t]+$/, "", name)  # trim whitespace
                        reading_desc = 0
                    } else if ($1 == "description:") {
                        description = substr($0, 13)
                        gsub(/^[ \t]+|[ \t]+$/, "", description)  # trim whitespace
                        reading_desc = 1
                    } else if (reading_desc && NF > 0 && $1 !~ /^[a-z]+:$/) {
                        # Continue reading multi-line description
                        description = description " " $0
                        gsub(/^[ \t]+|[ \t]+$/, "", description)
                    } else {
                        reading_desc = 0
                    }
                }
                in_frontmatter == 2 {
                    exit
                }
                END {
                    if (name != "" && name != "PAI")
                        print "* [" name "](" out "/claude/skills/" rel_path ") - " description
                }
            ' "$skill_file" >> $out/gemini/GEMINI.md
          done

          # Generate skills-list.json from all SKILL.md files. jq --arg escapes
          # the dir name and path; jq -s 'add' merges the per-skill objects so
          # filesystem names never need hand-written JSON quoting.
          find $out/claude/skills -name "SKILL.md" -type f | sort | while IFS= read -r skill_file; do
              rel_path="''${skill_file#$out/claude/skills/}"
              parent_dir=$(basename "$(dirname "$skill_file")")
              ${pkgs.jq}/bin/jq -n --arg k "$parent_dir" --arg v "$rel_path" '{($k): $v}'
          done | ${pkgs.jq}/bin/jq -s 'add // {}' > $out/opencode/skills-list.json

          ###########################################
          # SECTION 6: Perform template substitutions
          ###########################################
          # Main command wrapper substitutions
          substituteInPlace $out/bin/${perSystemConfig.pai.commandName} \
              --replace-quiet @paiBasePath@ "$out" \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
              --replace-quiet @assistantColor@ '${perSystemConfig.pai.assistantColor}' \
              --replace-quiet @userFullName@ '${perSystemConfig.pai.userFullName}' \
              --replace-quiet @automaticPrivacy@ '${lib.boolToString perSystemConfig.pai.automaticPrivacy}' \
              --replace-quiet @paiEnvPath@ '${envPathBase}' \
              --replace-quiet @privateModel@ '${perSystemConfig.pai.privateModel}'

          # Fleet CLI substitutions (if enabled)
          ${lib.optionalString perSystemConfig.pai.fleet.enable ''
            substituteInPlace $out/bin/pai-fleet \
                --replace-quiet @paiEnvPath@ '${envPathBase}' \
                --replace-quiet @commandName@ '${perSystemConfig.pai.commandName}'
          ''}

          # Router config substitutions (if enabled)
          ${lib.optionalString perSystemConfig.pai.automaticPrivacy ''

            substituteInPlace $out/.claude-code-router/config.json \
                --replace-quiet @ollamaHost@ '${perSystemConfig.pai.ollamaServer}' \
                --replace-quiet @paiBasePath@ "$out" \
                --replace-quiet @privateModel@ '${perSystemConfig.pai.privateModel}'
          ''}

          # Sandbox wrapper substitutions (if enabled)
          ${lib.optionalString perSystemConfig.pai.sandboxYolo.enable ''
            substituteInPlace $out/bin/${perSystemConfig.pai.commandName}-sandbox-yolo \
                --replace-quiet @paiBasePath@ "$out" \
                --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
                --replace-quiet @assistantColor@ '${perSystemConfig.pai.assistantColor}' \
                --replace-quiet @userFullName@ '${perSystemConfig.pai.userFullName}' \
                --replace-quiet @automaticPrivacy@ '${lib.boolToString perSystemConfig.pai.automaticPrivacy}' \
                --replace-quiet @privateModel@ '${perSystemConfig.pai.privateModel}' \
                --replace-quiet @paiEnvPath@ '${envPathBase}'

            substituteInPlace $out/claude/sandbox-settings.json \
                --replace-quiet @paiBasePath@ "$out" \
                --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}'
          ''}

          # Settings and MCP config substitutions
          substituteInPlace $out/claude/settings.json \
              --replace-quiet @paiBasePath@ "$out" \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}'

          substituteInPlace $out/claude/mcp.json \
              --replace-quiet @paiBasePath@ "$out" \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}'

          substituteInPlace $out/gemini/settings-defaults.json \
              --replace-quiet @ollamaHost@ '${perSystemConfig.pai.ollamaServer}' \
              --replace-quiet @paiBasePath@ "$out"
          substituteInPlace $out/codex/managed_config.toml \
              --replace-quiet @ollamaHost@ '${perSystemConfig.pai.ollamaServer}' \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
              --replace-quiet @paiEnvPath@ '${envPathBase}' \
              --replace-quiet @paiBasePath@ "$out"

          # Compute statusline counts at build time (nix store is read-only)
          skills_count=$(find $out/claude/skills -name SKILL.md 2>/dev/null | wc -l | tr -d ' ')
          mcps_count=$(${pkgs.jq}/bin/jq -r '.mcpServers | length' $out/claude/mcp.json 2>/dev/null || echo "0")
          mcp_names_raw=$(${pkgs.jq}/bin/jq -r '.mcpServers | keys | join(" ")' $out/claude/mcp.json 2>/dev/null || echo "")
          fabric_patterns_dir="$out/claude/skills/fabric/tools/patterns"
          if [ -d "$fabric_patterns_dir" ]; then
              fabric_count=$(find "$fabric_patterns_dir" -maxdepth 1 -type d -not -path "$fabric_patterns_dir" 2>/dev/null | wc -l | tr -d ' ')
          else
              fabric_count="0"
          fi
          substituteInPlace $out/claude/statusline-command.sh \
              --replace-quiet @paiBasePath@ "$out" \
              --replace-quiet @skills_count@ "$skills_count" \
              --replace-quiet @mcps_count@ "$mcps_count" \
              --replace-quiet @fabric_count@ "$fabric_count" \
              --replace-quiet @mcp_names_raw@ "$mcp_names_raw"

          substituteInPlace $out/.config/ccstatusline/settings.json \
              --replace-quiet @paiBasePath@ "$out" \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
              --replace-quiet @assistantColor@ '${perSystemConfig.pai.assistantColor}' \
              --replace-quiet @userFullName@ '${perSystemConfig.pai.userFullName}' \
              --replace-quiet @automaticPrivacy@ '${lib.boolToString perSystemConfig.pai.automaticPrivacy}' \
              --replace-quiet @skills_count@ "$skills_count" \
              --replace-quiet @mcps_count@ "$mcps_count" \
              --replace-quiet @fabric_count@ "$fabric_count" \
              --replace-quiet @mcp_names_raw@ "$mcp_names_raw" \
              --replace-quiet @privateModel@ '${perSystemConfig.pai.privateModel}'

          substituteInPlace $out/opencode/config.json \
              --replace-quiet @ollamaHost@ '${perSystemConfig.pai.ollamaServer}' \
              --replace-quiet @paiBasePath@ "$out"

          # Generic substitution for all hook source files (.ts/.js), including
          # caller-provided hooks copied in SECTION 5.5. Recursive so bundled
          # imports under lib/ and utils/ are covered before SECTION 7 compiles
          # entry-point hooks to JavaScript.
          find $out/claude/hooks -type f \( -name "*.ts" -o -name "*.js" \) | while read -r hookfile; do
              substituteInPlace "$hookfile" \
                  --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
                  --replace-quiet @paiBasePath@ "$out"
          done

          # CORE skill and GEMINI.md have additional user-specific variables.
          # @additionalCoreInstructions@ is replaced first so that any standard
          # placeholders inside the user-provided content also get substituted.
          substituteInPlace $out/gemini/GEMINI.md \
              --replace-quiet @additionalCoreInstructions@ "${perSystemConfig.pai.additionalCoreInstructions}" \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
              --replace-quiet @keyContacts@ '${perSystemConfig.pai.keyContacts}' \
              --replace-quiet @socialMedia@ '${perSystemConfig.pai.socialMedia}' \
              --replace-quiet @userFullName@ '${perSystemConfig.pai.userFullName}' \
              --replace-quiet @keyBio@ "${perSystemConfig.pai.keyBio}" \
              --replace-quiet @paiBasePath@ "$out"
          substituteInPlace $out/claude/skills/CORE/SKILL.md \
              --replace-quiet @additionalCoreInstructions@ "${perSystemConfig.pai.additionalCoreInstructions}" \
              --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
              --replace-quiet @keyContacts@ '${perSystemConfig.pai.keyContacts}' \
              --replace-quiet @socialMedia@ '${perSystemConfig.pai.socialMedia}' \
              --replace-quiet @userFullName@ '${perSystemConfig.pai.userFullName}' \
              --replace-quiet @keyBio@ "${perSystemConfig.pai.keyBio}" \
              --replace-quiet @paiBasePath@ "$out"

          # Fabric patterns list substitution (generated earlier in build).
          # Pass content via the environment (no -v backslash processing) and
          # splice with index()/substr -- literal on both sides, so a pattern
          # description containing & or \ cannot corrupt the output.
          if [ -f "$out/claude/skills/fabric/.patterns-list.txt" ]; then
              export PATTERNS_CONTENT=$(cat "$out/claude/skills/fabric/.patterns-list.txt")
              awk '
                  BEGIN { ph = "@fabricPatternsList@"; rep = ENVIRON["PATTERNS_CONTENT"]; phlen = length(ph) }
                  {
                      line = $0; result = ""
                      while ((i = index(line, ph)) > 0) {
                          result = result substr(line, 1, i - 1) rep
                          line = substr(line, i + phlen)
                      }
                      print result line
                  }
              ' "$out/claude/skills/fabric/SKILL.md" > "$out/claude/skills/fabric/SKILL.md.tmp"
              mv "$out/claude/skills/fabric/SKILL.md.tmp" "$out/claude/skills/fabric/SKILL.md"
              rm -f "$out/claude/skills/fabric/.patterns-list.txt"
              unset PATTERNS_CONTENT
          fi

          # Generic substitution for all *.md files in skills (except CORE which is handled above)
          # This allows parent modules to add skills with @assistantName@ and @paiBasePath@ placeholders
          find $out/claude/skills -name "*.md" -type f ! -path "*/CORE/*" | while read -r mdfile; do
              substituteInPlace "$mdfile" \
                  --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
                  --replace-quiet @paiBasePath@ "$out"
          done

          # Generic substitution for all *.md files in agents
          find $out/claude/agents -name "*.md" -type f | while read -r mdfile; do
              substituteInPlace "$mdfile" \
                  --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
                  --replace-quiet @paiBasePath@ "$out"
          done

          # Generic substitution for all *.md files in commands
          find $out/claude/commands -name "*.md" -type f | while read -r mdfile; do
              substituteInPlace "$mdfile" \
                  --replace-quiet @assistantName@ '${perSystemConfig.pai.assistantName}' \
                  --replace-quiet @paiBasePath@ "$out"
          done

          ###########################################
          # SECTION 7: Pre-compile TypeScript hooks
          ###########################################
          # IMPORTANT: We use Node.js (not Bun) to run hooks because:
          # - Bun has a ~5-10 second performance penalty when running files from /nix/store paths
          # - Node.js runs the same files from /nix/store in ~9ms
          # - This is a known issue with Bun on macOS + Nix store paths
          # We still use Bun for compilation since it's fast for that purpose
          echo "Pre-compiling TypeScript hooks to JavaScript for Node.js (parallel)..."
          export out
          find $out/claude/hooks -maxdepth 1 -name "*.ts" | \
            ${pkgs.parallel}/bin/parallel --will-cite '
              hookname=$(basename {} .ts)
              ${pkgs.bun}/bin/bun build {} --outfile '"$out"'/claude/hooks/$hookname.js --target node --minify 2>/dev/null
              rm {}
              ${pkgs.gnused}/bin/sed -i "1s|^#!.*|#!${pkgs.nodejs}/bin/node|" '"$out"'/claude/hooks/$hookname.js
              echo "  ✓ $hookname"
            '
          echo "Hook pre-compilation complete (using Node.js runtime)."

          # ai-journal CLI: the compiled hook doubles as the CLI entry point
          # (node shebang set above). Exposed like pai-fleet.
          ${lib.optionalString aiJournalCfg.enable ''
            chmod +x $out/claude/hooks/ai-journal.js
            ln -s $out/claude/hooks/ai-journal.js $out/bin/ai-journal
          ''}

        '';
      };
    in {
      packages.pai = pai;
      packages.laya = laya;

      # stdio: Claude spawns it per session; LAYA_PRELOAD=0 keeps it idle (no
      # torch/model load) until a laya tool is actually called.
      pai.mcpServers = lib.mkIf perSystemConfig.pai.otherTools.enableLaya {
        laya = {
          type = lib.mkDefault "stdio";
          command = lib.mkDefault "${laya}/bin/laya-mcp-server";
          env =
            {LAYA_PRELOAD = lib.mkDefault "0";}
            # Two parallel cold calls on MPS segfault inside transformers'
            # ModernBERT rotary embedding; CPU is stable (~0.3s warm vs ~0.15s).
            // lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
              LAYA_DEVICE = lib.mkDefault "cpu";
            };
        };
      };

      # Base Claude permission rules via lib.mkBefore so consumers' lib.mkAfter
      # appends to them and lib.mkForce replaces them (an option default would
      # be dropped by any definition, mkAfter included).
      pai.claudeSettings.permissions = {
        allow = lib.mkBefore [
          # this will result in a path like "//nix/store/wkcx98..." -- that double slash is necessary for
          # an absolute filesystem path instead of a project relative one
          # Read(path) rules cover all file-reading tools (Read/Glob/Grep)
          "Read(/@paiBasePath@**)"
          "Skill(*)" # not sure which should work
          "Skill(:*)"
          "Skill(claude:*)"

          # Common utilities
          "Bash(find:*)" # File searching (potentially dangerous)
          "Bash(ls:*)"
          "Bash(tree:*)"
          "Bash(wc:*)"
          "Bash(head:*)"
          "Bash(tail:*)"
          "Bash(diff:*)"
          "Bash(sort:*)"
          "Bash(uniq:*)"
          "Bash(cat:*)"
          "Bash(grep:*)"
          "Bash(jq:*)"

          # Common build commands
          "Bash(configure:*)"
          "Bash(make:*)"
          "Bash(just:*)"

          # Node.js ecosystem
          "Bash(npm *)"
          "Bash(pnpm *)"
          "Bash(npx *)"
          "Bash(yarn *)"
          "Bash(yarn lint *)"
          "Bash(node *)"
          "Bash(node --check *)"
          "Bash(bun *)"
          "Bash(tsc *)"

          # Scala
          "Bash(sbt:*)"
          "Bash(scala:*)"
          "Bash(scalac:*)"

          # Swift
          "Bash(xcodebuild:*)"
          "Bash(xcodegen generate:*)"
          "Bash(log show:*)"
          "Bash(log stream:*)"
          "Bash(swift:*)"
          "Bash(swiftc:*)"
          "Bash(swiftformat:*)"
          "Bash(swift-format:*)"
          "Bash(swiftlint:*)"
          "Bash(plutil:*)"
          "Bash(mdls:*)"

          # Git expansion
          "Bash(git status:*)"
          "Bash(git diff:*)"
          "Bash(git log:*)"
          "Bash(git branch:*)"
          "Bash(git checkout:*)"
          "Bash(git stash:*)"
          "Bash(git show:*)"
          "Bash(git fetch:*)"

          # Nix
          "Bash(nix:*)" # All nix commands

          # Python
          "Bash(pip:*)"
          "Bash(uv:*)"

          # Rust
          "Bash(cargo:*)"
          "Bash(rustc:*)"
          "Bash(/target/release/:*)"
          "Bash(/target/debug/:*)"

          # Misc utilities
          "Bash(which:*)" # Command location
          "Bash(type:*)" # Command type
          "Bash(file:*)" # File type detection
          "Bash(stat:*)" # File statistics
          "Bash(realpath:*)" # Path resolution
          "Bash(dirname:*)" # Directory extraction
          "Bash(basename:*)" # Basename extraction
          "Bash(readlink:*)"
          "Bash(rg:*)"
          "Bash(magick:*)"
          "Bash(vm_stat:*)"
          "Bash(wc:*)"

          # Other AI tools
          "Bash(fabric:*)"
          "Bash(gemini:*)"
          "Bash(codex:*)"
          "Bash(gsd-sdk *)"
          "Bash(gsd-tools *)"
          # Edit(path) rules cover all file-editing tools (Edit/Write/NotebookEdit)
          "Edit(.planning/**)"

          # Web
          "WebSearch"
          "WebFetch"

          # Misc
          "Read(/**)"
          "Read(/tmp/**)"
          "Bash(cat @paiBasePath@:*)"
          "Read(/@paiBasePath@/claude/**)"
          "Edit(./**)"
          "Edit(//tmp/**)"
        ];
        ask = lib.mkBefore [
          "Bash(sudo:*)"
          "Bash(git push:*)"
        ];
        deny = lib.mkBefore [
          "Bash(aws:*)"
          "Bash(gcp:*)"
          "Bash(gcloud:*)"
          "Bash(kubectl:*)"
          "Bash(vault:*)"
          "Bash(ironhide:*)"
          "Bash(diskutil:*)"
          "Bash(rm -rf /)"
          "Bash(rm -rf /*)"
          "Bash(rm -rf ~)"
          "Bash(rm -rf $HOME)"
          "Bash(rm -rf $PAI_HOME)"
          "Bash(rm -rf $PAI_DIR)"
          "Bash(sudo rm -rf /)"
          "Bash(sudo rm -rf /*)"
          "Bash(fork bomb)"
          "Bash(dd :*)"
          "Bash(dd if=/dev/zero of=/dev/sda)"
          "Bash(mkfs.ext4:*)"
          "Bash( /dev/sda)"
          "Bash(> /dev/sda)"
          "Read(./.dev.vars)"
          "Read(./.dev.vars.iron)"

          # Block secrets in .env* files from being read
          # If you need env that is public to be read, then use .public.env
          # Claude docs: "Bare filenames follow gitignore semantics and match at any depth, so Read(.env) and Read(**/.env) are equivalent"
          "Read(.env)"
          "Read(.env.*)"
          "Read(//**/.env)" # blocks .env file reading from other project dirs
          # Also block bash-based reads of .env* files
          "Bash(cat .env*)"
          "Bash(cat **/.env*)"
          "Bash(head .env*)"
          "Bash(tail .env*)"
          "Bash(less .env*)"
          "Bash(more .env*)"
          "Bash(* .env *)" # should block any command referencing .env
          "Bash(* .env.* *)" # should block any command referencing .env.whatever
        ];
      };

      # Base sandbox deny list via lib.mkBefore so consumers can lib.mkAfter
      # to append (an option default would be dropped by any definition).
      pai.sandboxYolo.denyPaths = lib.mkBefore ["~/.ssh" "~/.gnupg" "~/.aws" "~/.kube" "~/.config/gcloud"];

      # Set base hook configurations via lib.mkBefore (enables lib.mkAfter merging)
      # Users can use lib.mkAfter to append their hooks after these base hooks
      pai.claudeSettings.hooks = let
        # Fleet tracking hook, wired onto lifecycle events when enabled. Bash +
        # jq, so referenced as .sh directly (no .ts->.js compile step).
        fleet = event:
          lib.optional perSystemConfig.pai.fleet.enable {
            type = "command";
            command = "@paiBasePath@/claude/hooks/fleet-track.sh ${event}";
          };
        # AI usage journal hook (Stop/SessionEnd ingest, SessionStart sweep).
        aiJournal = event:
          lib.optional perSystemConfig.pai.aiJournal.enable {
            type = "command";
            command = "@paiBasePath@/claude/hooks/ai-journal.js hook ${event}";
          };
      in
        {
          UserPromptSubmit = lib.mkBefore [
            {
              hooks =
                [
                  {
                    type = "command";
                    command = "@paiBasePath@/claude/hooks/update-tab-titles.js";
                  }
                ]
                ++ fleet "UserPromptSubmit";
            }
          ];
          SessionStart = lib.mkBefore [
            {
              hooks =
                [
                  {
                    type = "command";
                    command = "@paiBasePath@/claude/hooks/load-core-context.js";
                  }
                  {
                    type = "command";
                    command = "@paiBasePath@/claude/hooks/initialize-pai-session.js";
                  }
                ]
                ++ fleet "SessionStart"
                ++ aiJournal "SessionStart";
            }
          ];
          Stop = lib.mkBefore [
            {
              hooks =
                [
                  {
                    type = "command";
                    command = "@paiBasePath@/claude/hooks/stop-hook.js";
                  }
                  {
                    type = "command";
                    command = "@paiBasePath@/claude/hooks/capture-all-events.js --event-type Stop";
                  }
                ]
                ++ fleet "Stop"
                ++ aiJournal "Stop";
            }
          ];
          PermissionRequest = lib.mkBefore [
            {
              hooks =
                [
                  {
                    type = "command";
                    command = "@paiBasePath@/claude/hooks/permission-prompt-hook.js";
                  }
                ]
                ++ fleet "PermissionRequest";
            }
          ];
        }
        // lib.optionalAttrs perSystemConfig.pai.fleet.enable {
          Notification = lib.mkBefore [
            {
              hooks = fleet "Notification";
            }
          ];
          # Flip a waiting/permission instance back to running once a tool
          # actually runs (i.e. the permission was granted).
          PostToolUse = lib.mkBefore [
            {
              hooks = fleet "PostToolUse";
            }
          ];
        }
        // lib.optionalAttrs (perSystemConfig.pai.fleet.enable || perSystemConfig.pai.aiJournal.enable) {
          SessionEnd = lib.mkBefore [
            {
              hooks = fleet "SessionEnd" ++ aiJournal "SessionEnd";
            }
          ];
        };
    };
  };
}

# Sourced by makeWrapper after PATH and secrets are set. Keep the user's
# writable CODEX_HOME, including auth, project trust, and existing config.
skills="${CODEX_HOME:-$HOME/.codex}/skills"
link="$skills/nix-pai-@commandName@"
target="@paiBasePath@/codex/skills"
mkdir -p "$skills"
if [[ ! -e "$link" && ! -L "$link" ]]; then
  ln -s "$target" "$link"
elif [[ -L "$link" && $(readlink "$link") == /nix/store/*/codex/skills ]]; then
  @coreutils@/bin/ln -sfnT "$target" "$link"
else
  echo "Leaving existing $link in place. PAI skills may be unavailable." >&2
fi

# Session flags also work for exec and app-server. Keep hook trust under
# Codex's control. Only the named wrapper supplies these hooks.
args=(
  -c 'project_doc_fallback_filenames=["CLAUDE.md"]'
  -c 'developer_instructions="Read @paiBasePath@/claude/skills/CORE/SKILL.md for PAI context. Use the available Codex tools and follow repository AGENTS.md."'
  -c 'history.persistence="none"'
  -c 'shell_environment_policy.inherit="core"'
  -c 'shell_environment_policy.exclude=["AWS_*","AZURE_*","GCP_*"]'
  -c 'model_providers.ollama-local={name="ollama-local",base_url="@ollamaHost@/v1",wire_api="responses"}'
)
if [[ -x "@paiBasePath@/bin/ai-journal" ]]; then
  for event in UserPromptSubmit PostModelRequest PostToolUse SubagentStart Stop Interrupt SessionEnd; do
    args+=(-c "hooks.$event=[{hooks=[{type=\"command\",command=\"@paiBasePath@/bin/ai-journal hook Codex\",timeout=3}]}]")
  done
fi
set -- "${args[@]}" "$@"

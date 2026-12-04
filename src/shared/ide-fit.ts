import type { DetectedIde, ProjectStack } from './types.ts';

export const IDE_NATIVE_STACKS: Readonly<Record<string, readonly ProjectStack[]>> = {
  idea: ['jvm'],
  webstorm: ['web'],
  pycharm: ['python'],
  goland: ['go'],
  rustrover: ['rust'],
  clion: ['cpp', 'rust'],
  rider: ['dotnet'],
};

export const STACK_PREFERRED_IDES: Readonly<Record<ProjectStack, readonly string[]>> = {
  jvm: ['idea', 'vscode', 'cursor', 'windsurf', 'zed'],
  web: ['vscode', 'cursor', 'windsurf', 'webstorm', 'zed', 'sublime'],
  python: ['pycharm', 'vscode', 'cursor', 'windsurf', 'zed'],
  go: ['goland', 'vscode', 'cursor', 'windsurf', 'zed'],
  rust: ['rustrover', 'clion', 'vscode', 'cursor', 'zed', 'windsurf'],
  cpp: ['clion', 'vscode', 'cursor', 'zed', 'windsurf'],
  dotnet: ['rider', 'vscode', 'cursor', 'windsurf', 'zed'],
};

export function detectFileStack(filePath: string): ProjectStack | null {
  const p = String(filePath || '').trim();
  if (!p) return null;
  if (/\.(?:java|kt|kts)$/i.test(p)) return 'jvm';
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|vue|svelte|css|scss|less|html)$/i.test(p)) return 'web';
  if (/\.(?:py|pyi)$/i.test(p)) return 'python';
  if (/\.go$/i.test(p)) return 'go';
  if (/\.rs$/i.test(p)) return 'rust';
  if (/\.(?:c|cc|cpp|cxx|h|hh|hpp)$/i.test(p)) return 'cpp';
  if (/\.(?:cs|fs|vb)$/i.test(p)) return 'dotnet';
  return null;
}

export function isIdeSuitableForStacks(
  ideId: string,
  stacks: readonly ProjectStack[] = [],
  targetFilePath = '',
): boolean {
  const nativeStacks = IDE_NATIVE_STACKS[ideId];
  if (!nativeStacks) return true;
  if (targetFilePath) {
    const fileStack = detectFileStack(targetFilePath);
    if (fileStack && nativeStacks.includes(fileStack)) return true;
  }
  if (!stacks.length) return true;
  return stacks.some((s) => nativeStacks.includes(s));
}

export function pickRecommendedIdeForStacks(
  ides: ReadonlyArray<Pick<DetectedIde, 'id' | 'installed' | 'running'>>,
  stacks: readonly ProjectStack[] = [],
  excludeIdeId = '',
): string {
  const eligible = ides.filter((i) => i.installed && i.id !== excludeIdeId && i.id !== 'custom');
  if (!eligible.length || !stacks.length) return '';

  const primary = stacks[0];
  const preferred = STACK_PREFERRED_IDES[primary] || [];
  for (const id of preferred) {
    const hit = eligible.find((i) => i.id === id && i.running);
    if (hit) return hit.id;
  }
  for (const id of preferred) {
    const hit = eligible.find((i) => i.id === id);
    if (hit) return hit.id;
  }

  const runningFit = eligible.find((i) => i.running && isIdeSuitableForStacks(i.id, stacks));
  if (runningFit) return runningFit.id;
  const installedFit = eligible.find((i) => isIdeSuitableForStacks(i.id, stacks));
  return installedFit?.id || '';
}

export interface IdeMismatchInfo {
  ideId: string;
  ideName: string;
  primaryStack: ProjectStack;
  suggestedIdeId: string;
  suggestedIdeName: string;
}

export function evaluateIdeMismatch({
  ideId,
  stacks = [],
  ides = [],
  targetFilePath = '',
}: {
  ideId: string;
  stacks?: readonly ProjectStack[];
  ides?: ReadonlyArray<Pick<DetectedIde, 'id' | 'name' | 'shortName' | 'installed' | 'running'>>;
  targetFilePath?: string;
}): IdeMismatchInfo | null {
  if (!ideId || !stacks.length) return null;
  if (isIdeSuitableForStacks(ideId, stacks, targetFilePath)) return null;

  const currentIde = ides.find((i) => i.id === ideId);
  const suggestedIdeId = pickRecommendedIdeForStacks(ides, stacks, ideId);
  const suggestedIde = suggestedIdeId ? ides.find((i) => i.id === suggestedIdeId) : null;

  return {
    ideId,
    ideName: currentIde?.shortName || currentIde?.name || ideId,
    primaryStack: stacks[0],
    suggestedIdeId,
    suggestedIdeName: suggestedIde?.shortName || suggestedIde?.name || '',
  };
}

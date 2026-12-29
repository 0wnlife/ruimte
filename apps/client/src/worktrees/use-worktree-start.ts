import { branchRefusal, defaultProvider, readChatPreferences, startingSelection, useNewAccountChoice } from '@adecore/agents-react/chat';
import type { AccountEntry } from '@adecore/agents-react/providers';
import { useProviders } from '@adecore/agents-react/state';
import { messageOf } from '@adecore/ui';
import type { AgentKind, GitRefsResult, GitRepo, ModelSelection, ProjectAccounts, Worktree } from '@ruimte/contracts';
import { useEffect, useState } from 'react';
import { availableAgents, startingAgent } from '@/state/agent-availability';
import { fireAndForget, TransportError, type Transport } from '@/transport-api/transport';
import { useTransport } from '@/workspace/context';
import { setAsWorktree } from '@/worktree-rules/worktree-sets';
import type { WorktreeWant } from '@/worktrees/make-worktree';
import { proposedBranch } from '@/worktrees/new-worktree-chat';
import { useWorktreeScope, type WorktreeScope, type WorktreeScopeChoice } from '@/worktrees/worktree-scope';

/* The commit the base names, or why there is none: a null failure when nothing here has that name. Null while it is looked up. */
type BaseCommit = { ref: string; commit: string; subject: string } | { failure: string | null } | null;

/* The linked worktree that has a branch out, which a start reuses; a worktree gone from disk is no place to start. */
export function reusableWorktree<Listed extends Pick<Worktree, 'branch' | 'missing'>>(worktrees: readonly Listed[], branch: string): Listed | null {
    return worktrees.find((worktree) => worktree.missing !== true && worktree.branch !== '(detached)' && worktree.branch === branch) ?? null;
}

/* The worktree a start describes: its branch from the base, or a reused branch as it stands. A null `port` leaves the port to the machine. */
export function wantedWorktree(start: WorktreeStart, port: number | null): WorktreeWant {
    const branch = start.branch.trim();
    const typedPort = start.reuses || port === null ? {} : { port };

    return start.scope.scope === 'set'
        ? { scope: 'set', branch, ...typedPort }
        : { scope: 'repository', branch, ...(start.reuses ? {} : { base: start.base.trim() }), ...typedPort };
}

/*
 * The refs of these checkouts. One git cannot read is left out, as a set leaves it out; with none left, the first
 * reason is the failure.
 */
async function readRefs(transport: Transport, checkouts: readonly string[]): Promise<GitRefsResult[]> {
    const answers = await Promise.allSettled(checkouts.map((cwd) => transport.request('git.refs', { cwd })));
    const read = answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []));
    const failed = answers.find((answer) => answer.status === 'rejected');

    if (read.length === 0 && failed !== undefined) {
        throw failed.reason;
    }

    return read;
}

/*
 * The worktrees a start can open instead of making one: those of the repository, or the sets. Only the machine knows
 * whether a set still holds every repository, and refuses it by name when it does not.
 */
async function readReusable(transport: Transport, folder: string, scope: WorktreeScope): Promise<readonly Worktree[]> {
    if (scope === 'repository') {
        return (await transport.request('git.worktree-list', { repo: folder })).worktrees;
    }

    const { sets } = await transport.request('git.worktreeSets', { folder, inspect: false });

    return sets.map(setAsWorktree);
}

/* A chat starts at the top of its worktree, so only a repository whose top is the project folder gives it the folder it expects. */
function isTopOf(folder: string | null): (repo: GitRepo) => boolean {
    return (repo) => repo.path === folder;
}

/* The accounts of the CLI a start may run on; `picked` is null until a person picks one, which leaves it to the project and their order. */
export interface WorktreeStartAccounts {
    picked: string | null;
    offered: readonly AccountEntry[];
    providerName: string;
    nameOf(entry: AccountEntry): string;
}

export interface WorktreeStart {
    /* The repository of the folder, or every repository it holds. */
    scope: WorktreeScopeChoice;
    /* What the base can be; null while it is read, and for a set, which has no base. */
    refs: GitRefsResult | null;
    /* Why the branches could not be read (not a git repository, no machine); null while it works or when it did. */
    refsFailure: string | null;
    branch: string;
    setBranch(branch: string): void;
    base: string;
    setBase(base: string): void;
    branchProblem: string | null;
    /* The branch already has a worktree: the start opens it, and a base does not apply. */
    reuses: boolean;
    /* The port of the worktree it reuses; null for a new one, or one without. */
    reusedPort: number | null;
    commit: BaseCommit;
    baseKnown: boolean;
    provider: AgentKind | null;
    selection: ModelSelection | null;
    /* An account belongs to one CLI, so another CLI drops the one picked. */
    pickProvider(provider: AgentKind, selection: ModelSelection): void;
    /* Null while there is nothing to choose: fewer than two accounts that are on. */
    accounts: WorktreeStartAccounts | null;
    pickAccount(account: string | null): void;
    ready: boolean;
}

/*
 * The branch, base and model a chat in a new worktree starts with, the branch a short made-up name that no
 * branch has. `rule` is what the project it starts in says of accounts, and `sets` whether the start can be a set.
 */
export function useWorktreeStart(folder: string | null, { rule = null, sets }: { rule?: ProjectAccounts | null; sets: boolean }): WorktreeStart | null {
    const transport = useTransport();
    const providers = useProviders((s) => s.providers);
    const pickable = availableAgents(providers, 'chat');
    const [refsRead, setRefsRead] = useState<{ checkouts: string; refs: readonly GitRefsResult[] | null; failure: string | null } | null>(null);
    const [typedBranch, setBranch] = useState<string | null>(null);
    const [typedBase, setBase] = useState<string | null>(null);
    const [listed, setListed] = useState<{ scope: WorktreeScope; worktrees: readonly Worktree[] } | null>(null);
    const [commit, setCommit] = useState<BaseCommit>(null);
    const [pick, setPick] = useState<{ provider: AgentKind; selection: ModelSelection } | null>(null);
    const [pickedAccount, setPickedAccount] = useState<string | null>(null);
    const scopeChoice = useWorktreeScope(folder, isTopOf(folder), sets);
    const { scope, repos } = scopeChoice;
    // As text, since the list is a new array on every render and the effect below runs once per change.
    const checkouts = (scope === 'set' ? repos.map((repo) => repo.path) : [folder ?? '']).join('\0');
    const known = refsRead?.checkouts === checkouts ? refsRead : null;
    const refs = known?.refs ?? null;
    const worktrees = listed !== null && listed.scope === scope ? listed.worktrees : [];

    const locals = (refs ?? [])
        .flatMap((read) => read.refs)
        .filter((ref) => ref.kind === 'local')
        .map((ref) => ref.name);
    const [generated, setGenerated] = useState<string | null>(null);
    if (generated === null && refs !== null) {
        setGenerated(proposedBranch(locals));
    }
    const branch = typedBranch ?? generated ?? '';
    const own = scope === 'set' ? null : (refs?.[0] ?? null);
    const base = typedBase ?? own?.current ?? '';
    const baseName = base.trim();
    const preferences = readChatPreferences();
    const provider = pick?.provider ?? startingAgent(pickable, defaultProvider(preferences));
    const info = pickable.find((entry) => entry.kind === provider);
    const selection = pick?.selection ?? (info ? startingSelection(preferences, info) : null);
    const choice = useNewAccountChoice(provider, rule);
    const accounts =
        choice.status === 'ready' && choice.offered.length > 1
            ? {
                  // One that was turned off or removed while the dialog is open is no pick any more.
                  picked: choice.offered.some((entry) => entry.id === pickedAccount) ? pickedAccount : null,
                  offered: choice.offered,
                  providerName: choice.providerName,
                  nameOf: choice.nameOf
              }
            : null;
    const reused = reusableWorktree(worktrees, branch.trim());
    const reuses = reused !== null;
    const branchProblem = refs === null || reuses ? null : branchRefusal(branch, locals);
    const baseKnown = commit !== null && 'ref' in commit && commit.ref === baseName;

    useEffect(() => {
        if (folder === null) {
            return;
        }
        let current = true;
        readRefs(transport, checkouts.split('\0'))
            .then((read) => {
                if (current) {
                    setRefsRead({ checkouts, refs: read, failure: null });
                }
            })
            .catch((e: unknown) => {
                if (current) {
                    setRefsRead({ checkouts, refs: null, failure: messageOf(e) });
                }
            });
        return () => {
            current = false;
        };
    }, [transport, folder, checkouts]);

    useEffect(() => {
        if (folder === null || scope === null) {
            return;
        }
        let current = true;
        void fireAndForget(
            'Reading the worktrees of a folder',
            readReusable(transport, folder, scope).then((worktrees) => {
                if (current) {
                    setListed({ scope, worktrees });
                }
            })
        );
        return () => {
            current = false;
        };
    }, [transport, folder, scope]);

    useEffect(() => {
        if (folder === null || scope === 'set' || baseName === '') {
            return;
        }
        let current = true;
        const timer = setTimeout(() => {
            transport
                .request('git.ref-commit', { cwd: folder, ref: baseName })
                .then((answer) => {
                    if (current) {
                        setCommit({ ref: baseName, ...answer });
                    }
                })
                .catch((e: unknown) => {
                    if (current) {
                        setCommit({ failure: e instanceof TransportError && e.code === 'ref-not-found' ? null : messageOf(e) });
                    }
                });
        }, 200);
        return () => {
            current = false;
            clearTimeout(timer);
        };
    }, [transport, folder, scope, baseName]);

    if (folder === null) {
        return null;
    }
    return {
        scope: scopeChoice,
        refs: own,
        refsFailure: known?.failure ?? null,
        branch,
        setBranch,
        base,
        setBase,
        branchProblem,
        reuses,
        reusedPort: reused?.port ?? null,
        commit,
        baseKnown,
        provider,
        selection,
        pickProvider: (next, chosen) => {
            setPick({ provider: next, selection: chosen });

            if (next !== provider) {
                setPickedAccount(null);
            }
        },
        accounts,
        pickAccount: setPickedAccount,
        ready:
            scope !== null && branchProblem === null && branch.trim() !== '' && (reuses || (scope === 'set' ? refs !== null : baseKnown)) && provider !== null
    };
}

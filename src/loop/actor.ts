/** An actor's login. GraphQL leaves off an app's `[bot]`, without which it reads as the account of the same name. */
export function actorLogin(actor: unknown): string {
  const { __typename: type, login } = (actor ?? {}) as { __typename?: unknown; login?: unknown };
  return typeof login !== 'string' || login === '' ? '' : type === 'Bot' && !login.endsWith('[bot]') ? `${login}[bot]` : login;
}

/** GitHub's `author_association` values for people with standing in the repository. */
export function isCollaborator(association: string): boolean {
  return ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association.trim());
}

// A goal's folder (docs/goal-sessions.md): one directory in the workspace for
// everything a goal produces, named in each of its turns, so a later turn finds
// what an earlier one wrote instead of writing it again elsewhere. A goal
// session was seen writing the same daily report to the workspace root,
// reports/, self/updates/ and workspace/workspace/ in turn.

// goalFolderSlugLen bounds the description part of a goal's folder name.
const goalFolderSlugLen = 40;

// goalFolderIDLen is the longest id a folder name keeps whole.
const goalFolderIDLen = 16;

// GoalFolder is the workspace folder for a goal's output: goals/, then a slug
// of its description and the start of its id, which keeps two goals with the
// same words apart. It ends in a slash.
export function GoalFolder(id: string, description: string): string {
  let b = "";
  let dash = false;
  for (const r of description.toLowerCase()) {
    const code = r.codePointAt(0)!;
    const isAsciiLetterDigit = code < 128 && /[a-z0-9]/.test(r);
    if (isAsciiLetterDigit) {
      if (dash && b.length > 0) {
        b += "-";
      }
      dash = false;
      b += r;
    } else {
      dash = true;
    }
    if (b.length >= goalFolderSlugLen) {
      break;
    }
  }
  let slug = b.replace(/-+$/, "");
  if (slug.length > goalFolderSlugLen) {
    slug = slug.slice(0, goalFolderSlugLen).replace(/-+$/, "");
  }
  // A generated id is a UUID, whose first 8 characters are enough; a name a
  // [[process]] block gave its goal is kept whole.
  let short = id;
  if (short.length > goalFolderIDLen) {
    short = short.slice(0, 8);
  }
  if (slug === "") {
    return "goals/" + short + "/";
  }
  return "goals/" + slug + "-" + short + "/";
}

// camelCase alias for consistency with the function-naming convention.
export { GoalFolder as goalFolder };

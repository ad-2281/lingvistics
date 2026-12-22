#!/usr/bin/env python3
"""
scripts/prepare_lesson.py

Lesson Content Preparation Script — OLR „Solomon Marcus" Course Platform.

Processes raw HTML lesson & homework files (by default from input_raw_lessons/)
and creates/updates the full input_content/ folder structure required by
scripts/ingest_content.py — fully idempotently.

Key behaviors:
  • By default (no --files / no --lesson-index), scans ALL HTML files in
    input_raw_lessons/, groups them by (module_index, lesson_index), and
    prepares every detected lesson in one run.
  • Auto-detects file roles: files containing any teacher-only selector are
    classified as LESSON files; all others as HOMEWORK exercise files.
  • Auto-detects grading mode:
      - Self-contained JS grading (homeworkKey, gradeHomework, etc.) gets a
        minimal grading_rules.json with only policy flags (allow_retakes,
        reveal_on_exhausted).
      - Otherwise extracts form field IDs/names for a server-side skeleton.
  • Idempotent metadata preservation:
      - Existing module_meta.json (slug, title, description, order_index,
        is_published, is_restricted) is ALWAYS preserved unless explicitly
        overridden with --module-slug / --module-title / --module-index.
      - Existing grading_rules.json (lesson_slug, lesson_title, order_index,
        is_published, and all configured exercises/fields/policies) is ALWAYS
        preserved unless explicitly overridden with CLI flags.
      - HTML files are only overwritten when missing or when --overwrite is
        passed AND their content actually differs.
      - Files whose resulting content is identical are left untouched ([UNCHANGED]).
"""

import argparse
import json
import re
import shutil
import sys
from collections import defaultdict
from pathlib import Path

# ---------------------------------------------------------------------------
# Selectors that mark an HTML file as a LESSON (teacher) file.
# Must stay in sync with ingest_content.py::TEACHER_SELECTORS.
# ---------------------------------------------------------------------------
TEACHER_CONTENT_MARKERS = [
    'data-role="teacher"',
    "data-role='teacher'",
    "data-teacher-only",
    'class="teacher-note"',
    'class="teacher-notes"',
    'class="nota-profesorului"',
    'class="ghid-profesor"',
    'class="teacher-only"',
    'class="barem-profesor"',
    'id="teacher-panel"',
    "data-teacher-panel",
    # Teacher UI buttons
    'data-action="toggle-teacher-mode"',
    'id="btn-teacher-mode"',
    'class="btn-teacher-mode"',
    "toggleTeacher",
    "teacherMode",
    # View-switcher label used in teaching HTML files
    "Mod Profesor",
    "mode-toggle-btn",
]

# Markers that indicate a homework file contains self-contained JS grading.
# Must stay in sync with ingest_content.py::SELF_CONTAINED_GRADING_MARKERS.
SELF_CONTAINED_GRADING_MARKERS = [
    "homeworkKey",
    "gradeHomework",
    "checkHomework",
    "checkAnswers",
    "autoGrade",
]


def slugify(text: str) -> str:
    """Convert a human-readable string to a URL-friendly slug."""
    text = text.lower().strip()
    for src, dst in [("ă", "a"), ("â", "a"), ("î", "i"), ("ș", "s"), ("ț", "t"),
                     ("Ă", "a"), ("Â", "a"), ("Î", "i"), ("Ș", "s"), ("Ț", "t")]:
        text = text.replace(src, dst)
    text = re.sub(r"[^a-z0-9\s-]", "", text)
    text = re.sub(r"[\s_]+", "-", text)
    text = re.sub(r"-+", "-", text)
    return text.strip("-")


def zero_pad(n: int) -> str:
    return str(n).zfill(2)


def detect_role(html_path: Path) -> str:
    """Return 'lesson' if any teacher marker is found, else 'homework'."""
    content = html_path.read_text(encoding="utf-8", errors="replace")
    for marker in TEACHER_CONTENT_MARKERS:
        if marker in content:
            return "lesson"
    return "homework"


def detect_self_contained_grading(html_path: Path) -> bool:
    """Return True if the HTML contains a self-contained JS grading system."""
    content = html_path.read_text(encoding="utf-8", errors="replace")
    return any(marker in content for marker in SELF_CONTAINED_GRADING_MARKERS)


def extract_title(html_path: Path) -> str:
    """Extract the page title from <title> tag or first <h1>, fallback to filename stem."""
    content = html_path.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"<title[^>]*>(.*?)</title>", content, re.IGNORECASE | re.DOTALL)
    if m:
        return re.sub(r"\s+", " ", m.group(1)).strip()
    m = re.search(r"<h1[^>]*>(.*?)</h1>", content, re.IGNORECASE | re.DOTALL)
    if m:
        return re.sub(r"<[^>]+>", "", m.group(1)).strip()
    return html_path.stem.replace("_", " ").replace("-", " ").title()


def detect_lesson_index_from_path(html_path: Path) -> int | None:
    """Extract lesson number from filename, parent folder, or HTML title."""
    candidates = [html_path.name, html_path.parent.name]
    for text in candidates:
        m = re.search(r'(?:lec[tț]ia|lesson)[_\s-]*0*(\d+)', text, re.IGNORECASE)
        if m:
            return int(m.group(1))
    # Fallback to HTML title
    title = extract_title(html_path)
    m = re.search(r'(?:lec[tț]ia|lesson)[_\s-]*0*(\d+)', title, re.IGNORECASE)
    if m:
        return int(m.group(1))
    # Last resort: leading/standalone digit in filename stem
    m = re.search(r'(?:^|[_\s-])0*(\d+)(?:[_\s-]|$)', html_path.stem)
    if m:
        return int(m.group(1))
    return None


def detect_module_index_from_path(html_path: Path) -> int | None:
    """Extract module number from filename, parent folder, or HTML title."""
    candidates = [html_path.name, html_path.parent.name]
    for text in candidates:
        m = re.search(r'(?:modul(?:ul)?|module)[_\s-]*0*(\d+)', text, re.IGNORECASE)
        if m:
            return int(m.group(1))
    title = extract_title(html_path)
    m = re.search(r'(?:modul(?:ul)?|module)[_\s-]*0*(\d+)', title, re.IGNORECASE)
    if m:
        return int(m.group(1))
    return None


def extract_homework_fields(html_path: Path) -> dict:
    """
    Extract all input/select/textarea IDs/names from a homework HTML file and
    return a skeleton grading_rules fields dict.
    """
    content = html_path.read_text(encoding="utf-8", errors="replace")
    pattern = re.compile(
        r'<(?:input|select|textarea)[^>]+>',
        re.IGNORECASE | re.DOTALL,
    )
    key_pattern = re.compile(
        r'(?:id|name|data-question-key)=["\']([^"\']+)["\']',
        re.IGNORECASE,
    )
    fields = {}
    for tag_match in pattern.finditer(content):
        tag = tag_match.group(0)
        for key_match in key_pattern.finditer(tag):
            key = key_match.group(1)
            if key in ("", "submit", "reset"):
                continue
            if key not in fields:
                fields[key] = {
                    "type": "exact_normalized",
                    "accepted": [],
                    "points": 0,
                    "hint": "TODO: add accepted answers and points."
                }
    return fields


def find_existing_module_dir(content_dir: Path, mod_idx: int) -> Path:
    """Locate an existing module directory matching mod_idx (by meta order_index or name)."""
    if content_dir.exists():
        # First match by module_meta.json order_index
        for d in sorted(content_dir.iterdir()):
            if not d.is_dir():
                continue
            meta_file = d / "module_meta.json"
            if meta_file.exists():
                try:
                    meta = json.loads(meta_file.read_text(encoding="utf-8"))
                    if meta.get("order_index") == mod_idx:
                        return d
                except Exception:
                    pass

    for candidate in (
        f"modulul_{zero_pad(mod_idx)}",
        f"modulul_{mod_idx}",
        f"modulul_{zero_pad(mod_idx)}_demo",
    ):
        if (content_dir / candidate).exists():
            return content_dir / candidate

    return content_dir / f"modulul_{zero_pad(mod_idx)}"


def load_json_safe(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[WARN] Could not parse existing JSON '{path}': {exc}")
        return None


def write_json_idempotent(path: Path, data: dict, dry_run: bool = False) -> str:
    """Write JSON only if missing or changed. Returns status label."""
    new_text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    if path.exists():
        old_text = path.read_text(encoding="utf-8")
        try:
            if json.loads(old_text) == data:
                print(f"[UNCHANGED] {path}")
                return "unchanged"
        except Exception:
            if old_text == new_text:
                print(f"[UNCHANGED] {path}")
                return "unchanged"
        status = "updated"
    else:
        status = "created"

    if dry_run:
        print(f"[DRY-RUN {status.upper()}] {path}")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(new_text, encoding="utf-8")
        print(f"[{status.upper()}] {path}")
    return status


def copy_html_idempotent(src: Path, dest: Path, overwrite: bool, dry_run: bool) -> str:
    """Copy HTML file idempotently: skip if identical; respect --overwrite if different."""
    if dest.exists():
        if src.read_bytes() == dest.read_bytes():
            print(f"[UNCHANGED] {dest}")
            return "unchanged"
        if not overwrite:
            print(f"[SKIP] {dest} already exists and differs from source (use --overwrite to replace).")
            return "skipped"
        action = "updated"
    else:
        action = "created"

    if dry_run:
        print(f"[DRY-RUN {action.upper()}] {src.name} → {dest}")
    else:
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        print(f"[{action.upper()}] {src.name} → {dest}")
    return action


def build_exercise_entry(
    lesson_slug: str,
    lesson_title: str,
    dest_name: str,
    hw_src: Path,
    order_index: int,
    allow_retakes: bool | None,
    reveal_on_exhausted: bool | None,
    existing_ex: dict | None = None,
) -> dict:
    """Build or merge a single exercise entry without clobbering teacher-configured fields."""
    if detect_self_contained_grading(hw_src):
        detected_mode = "client_self_contained"
    else:
        detected_mode = "server_side"

    if existing_ex is not None:
        ex = dict(existing_ex)
        # Preserve existing fields, title, slug, grading_mode, max_score, policies unless explicitly overridden
        ex.setdefault("source_file", dest_name)
        ex.setdefault("category", "homework")
        ex.setdefault("order_index", order_index)
        ex.setdefault("is_published", True)
        ex.setdefault("max_score", 100)
        ex.setdefault("max_attempts", 1)
        if allow_retakes is not None:
            ex["allow_retakes"] = allow_retakes
        else:
            ex.setdefault("allow_retakes", False)

        ex_mode = ex.get("grading_mode") or detected_mode
        if ex_mode == "client_self_contained":
            ex["grading_mode"] = "client_self_contained"
            if reveal_on_exhausted is not None:
                ex["reveal_on_exhausted"] = reveal_on_exhausted
            else:
                ex.setdefault("reveal_on_exhausted", True)
        else:
            ex.setdefault("fields", {})
        return ex

    stem = Path(dest_name).stem
    ex_slug = f"{lesson_slug}-tema" if stem == "homework" else f"{lesson_slug}-{slugify(stem)}"
    ex = {
        "slug": ex_slug,
        "title": f"Temă: {lesson_title}",
        "category": "homework",
        "source_file": dest_name,
        "grading_mode": detected_mode,
        "allow_retakes": False if allow_retakes is None else allow_retakes,
        "max_attempts": 1,
        "order_index": order_index,
        "is_published": True,
        "max_score": 100,
    }
    if detected_mode == "client_self_contained":
        ex["reveal_on_exhausted"] = True if reveal_on_exhausted is None else reveal_on_exhausted
        print(f"[SCAN] '{hw_src.name}' → self-contained JS grading detected. No field config needed.")
    else:
        fields = extract_homework_fields(hw_src)
        ex["fields"] = fields
        print(f"[SCAN] '{hw_src.name}' → server-side grading. Extracted {len(fields)} form field(s).")
    return ex


def group_raw_files(source_files: list[Path], forced_mod: int | None, forced_les: int | None) -> list[tuple[int, int, list[Path]]]:
    """
    Group source HTML files into (module_index, lesson_index, files) buckets.
    When both forced_mod and forced_les are provided (or --files specifies a single lesson),
    files stay grouped cleanly.
    """
    if forced_les is not None:
        mod_idx = forced_mod if forced_mod is not None else 1
        return [(mod_idx, forced_les, source_files)]

    groups: dict[tuple[int, int], list[Path]] = defaultdict(list)
    unassigned: list[Path] = []

    for f in source_files:
        m_idx = forced_mod if forced_mod is not None else detect_module_index_from_path(f)
        l_idx = detect_lesson_index_from_path(f)
        if l_idx is None:
            unassigned.append(f)
        else:
            groups[(m_idx if m_idx is not None else 1, l_idx)].append(f)

    # Attach any unnumbered files to the sole group if there is only one, else default (1, 1)
    if unassigned:
        if len(groups) == 1:
            sole_key = next(iter(groups.keys()))
            groups[sole_key].extend(unassigned)
        else:
            groups[(forced_mod if forced_mod is not None else 1, 1)].extend(unassigned)

    return [(k[0], k[1], sorted(v, key=lambda p: p.name)) for k, v in sorted(groups.items())]


def process_lesson_group(
    mod_idx: int,
    les_idx: int,
    group_files: list[Path],
    content_dir: Path,
    args,
) -> dict:
    """Prepare one (module_index, lesson_index) lesson group idempotently."""
    lesson_file: Path | None = None
    homework_files: list[Path] = []

    for f in group_files:
        role = detect_role(f)
        print(f"[DETECT] '{f.name}' → {role.upper()}")
        if role == "lesson":
            if lesson_file is not None:
                print(f"[WARN] Multiple lesson files detected for Module {mod_idx} / Lesson {les_idx}; using '{lesson_file.name}'")
                homework_files.append(f)
            else:
                lesson_file = f
        else:
            homework_files.append(f)

    if lesson_file is None:
        print(f"[WARN] No lesson file detected for Module {mod_idx} / Lesson {les_idx}; using '{group_files[0].name}' as lesson.")
        lesson_file = group_files[0]
        homework_files = group_files[1:]

    # ------------------------------------------------------------------
    # Resolve module directory and preserve existing module_meta.json
    # ------------------------------------------------------------------
    module_dir = find_existing_module_dir(content_dir, mod_idx)
    meta_file = module_dir / "module_meta.json"
    existing_meta = load_json_safe(meta_file)

    detected_lesson_title = extract_title(lesson_file)
    clean_title = re.sub(r"^Lec[tț]ia\s+\d+\s*[:\-—]\s*", "", detected_lesson_title, flags=re.IGNORECASE).strip()

    if existing_meta is not None:
        # Keep existing module name, slug, number, description, and flags unless explicitly overridden
        module_slug = args.module_slug if args.module_slug is not None else existing_meta.get("slug", f"modulul-{zero_pad(mod_idx)}")
        module_title = args.module_title if args.module_title is not None else existing_meta.get("title", f"Modulul {mod_idx}: {clean_title}")
        module_order = args.module_index if args.module_index is not None else existing_meta.get("order_index", mod_idx)
        module_meta = dict(existing_meta)
        module_meta["slug"] = module_slug
        module_meta["title"] = module_title
        module_meta["order_index"] = module_order
        module_meta.setdefault("description", "")
        module_meta.setdefault("is_published", True)
        module_meta.setdefault("is_restricted", False)
    else:
        module_slug = args.module_slug or f"modulul-{zero_pad(mod_idx)}"
        module_title = args.module_title or f"Modulul {mod_idx}: {clean_title}"
        module_order = args.module_index if args.module_index is not None else mod_idx
        module_meta = {
            "slug": module_slug,
            "title": module_title,
            "description": "",
            "order_index": module_order,
            "is_published": True,
            "is_restricted": False,
        }

    # ------------------------------------------------------------------
    # Resolve lesson directory and preserve existing grading_rules.json
    # ------------------------------------------------------------------
    lesson_dir_name = f"lectia_{zero_pad(les_idx)}"
    lesson_dir = module_dir / lesson_dir_name
    rules_file = lesson_dir / "grading_rules.json"
    existing_rules = load_json_safe(rules_file)

    if existing_rules is not None:
        # Keep existing lesson name, slug, number, published flag unless explicitly overridden
        lesson_slug = args.lesson_slug if args.lesson_slug is not None else existing_rules.get("lesson_slug", f"{module_slug}-lectia-{zero_pad(les_idx)}")
        lesson_title = args.lesson_title if args.lesson_title is not None else existing_rules.get("lesson_title", detected_lesson_title or f"Lecția {les_idx}")
        lesson_order = args.lesson_index if args.lesson_index is not None else existing_rules.get("order_index", les_idx)
        rules_is_published = existing_rules.get("is_published", True)
    else:
        lesson_slug = args.lesson_slug or f"{module_slug}-lectia-{zero_pad(les_idx)}"
        lesson_title = args.lesson_title or detected_lesson_title or f"Lecția {les_idx}"
        lesson_order = args.lesson_index if args.lesson_index is not None else les_idx
        rules_is_published = True

    print()
    print("=" * 60)
    print(f"LESSON PREPARATION PLAN — Module {module_order} / Lesson {lesson_order}")
    print("=" * 60)
    print(f"  Module dir          : {module_dir}")
    print(f"  Lesson dir          : {lesson_dir}")
    print(f"  Module slug / title : {module_slug} | {module_title}")
    print(f"  Lesson slug / title : {lesson_slug} | {lesson_title}")
    print(f"  Lesson file         : {lesson_file.name} → lesson.html")
    for hw in homework_files:
        dest_name = "homework.html" if len(homework_files) == 1 else hw.name
        print(f"  Homework            : {hw.name} → {dest_name}")
    print(f"  Allow retakes flag  : {'(preserve)' if args.allow_retakes is None else args.allow_retakes}")
    print(f"  Reveal flag         : {'(preserve)' if args.reveal_on_exhausted is None else args.reveal_on_exhausted}")
    print()

    # Copy HTML files idempotently
    lesson_html_status = copy_html_idempotent(lesson_file, lesson_dir / "lesson.html", args.overwrite, args.dry_run)

    hw_dest_names: list[str] = []
    hw_statuses: list[str] = []
    for hw_src in homework_files:
        dest_name = "homework.html" if len(homework_files) == 1 else hw_src.name
        hw_dest_names.append(dest_name)
        hw_statuses.append(copy_html_idempotent(hw_src, lesson_dir / dest_name, args.overwrite, args.dry_run))

    # Build/merge grading_rules.json idempotently (preserving existing fields & metadata)
    existing_exercises = (existing_rules or {}).get("exercises", [])
    existing_by_source = {ex.get("source_file", "homework.html"): ex for ex in existing_exercises}
    merged_exercises: list[dict] = []
    seen_sources: set[str] = set()

    for idx, (hw_src, dest_name) in enumerate(zip(homework_files, hw_dest_names), start=1):
        seen_sources.add(dest_name)
        existing_ex = existing_by_source.get(dest_name)
        # On existing rules, keep teacher-configured policies unless explicitly overridden on CLI
        merged_ex = build_exercise_entry(
            lesson_slug=lesson_slug,
            lesson_title=lesson_title,
            dest_name=dest_name,
            hw_src=hw_src,
            order_index=idx,
            allow_retakes=args.allow_retakes,
            reveal_on_exhausted=args.reveal_on_exhausted,
            existing_ex=existing_ex,
        )
        merged_exercises.append(merged_ex)

    # Retain any additional existing exercise entries not overwritten by current raw files
    for ex in existing_exercises:
        src_name = ex.get("source_file", "homework.html")
        if src_name not in seen_sources:
            merged_exercises.append(ex)

    rules = {
        "lesson_slug": lesson_slug,
        "lesson_title": lesson_title,
        "order_index": lesson_order,
        "is_published": rules_is_published,
        "exercises": merged_exercises,
    }
    rules_status = write_json_idempotent(rules_file, rules, dry_run=args.dry_run)
    meta_status = write_json_idempotent(meta_file, module_meta, dry_run=args.dry_run)

    return {
        "module_dir": module_dir,
        "lesson_dir": lesson_dir,
        "hw_dest_names": hw_dest_names,
        "statuses": {
            "lesson_html": lesson_html_status,
            "homework": hw_statuses,
            "rules": rules_status,
            "module_meta": meta_status,
        },
    }


def prepare_lesson(args) -> None:
    repo_root = Path(__file__).resolve().parent.parent

    if args.raw_dir:
        raw_dir = Path(args.raw_dir)
        if not raw_dir.is_absolute():
            raw_dir = Path.cwd() / raw_dir
    else:
        raw_dir = repo_root / "input_raw_lessons"

    if args.content_dir:
        content_dir = Path(args.content_dir)
        if not content_dir.is_absolute():
            content_dir = Path.cwd() / content_dir
    else:
        content_dir = repo_root / "input_content"

    # Resolve source HTML files
    if args.files:
        source_files = []
        for f_str in args.files:
            p = Path(f_str)
            if p.exists():
                source_files.append(p)
            elif (raw_dir / f_str).exists():
                source_files.append(raw_dir / f_str)
            else:
                print(f"[ERROR] File not found: {f_str} (checked current dir and {raw_dir})")
                sys.exit(1)
    else:
        if not raw_dir.exists():
            print(f"[ERROR] Raw lessons directory does not exist: {raw_dir}")
            sys.exit(1)

        # Gather root HTML files and immediate subdirectory HTML files
        root_html = list(raw_dir.glob("*.html")) + list(raw_dir.glob("*.htm"))
        sub_html = list(raw_dir.glob("*/*.html")) + list(raw_dir.glob("*/*.htm"))
        all_raw_html = sorted(set(root_html + sub_html))

        if not all_raw_html:
            print(f"[ERROR] No HTML files found in raw directory: {raw_dir}")
            sys.exit(1)

        if args.lesson_index is not None:
            les_str = str(args.lesson_index)
            filtered = [
                f for f in all_raw_html
                if re.search(r'(?:lec[tț]ia|lesson|l)[_\s-]*0*' + les_str + r'(?:[^\d]|$)', f.name, re.IGNORECASE)
                or re.search(r'(?:^|[_\s-])0*' + les_str + r'(?:[_\s-]|$)', f.stem)
            ]
            source_files = filtered if filtered else all_raw_html
        else:
            source_files = all_raw_html

    print(f"[INFO] Found {len(source_files)} source file(s) from: {raw_dir if not args.files else 'command line / raw_dir'}")

    # Group files by (module_index, lesson_index) so ALL lessons are prepared by default
    groups = group_raw_files(source_files, args.module_index, args.lesson_index)
    print(f"[INFO] Grouped into {len(groups)} lesson(s): {[(m, l) for m, l, _ in groups]}")

    # Only allow single-lesson overrides (--lesson-title/--lesson-slug) when targeting one lesson
    if len(groups) > 1 and (args.lesson_title is not None or args.lesson_slug is not None):
        print("[ERROR] --lesson-title / --lesson-slug can only be used when preparing a single lesson (use --lesson-index or --files).")
        sys.exit(1)

    results = []
    for mod_idx, les_idx, group_files in groups:
        results.append(process_lesson_group(mod_idx, les_idx, group_files, content_dir, args))

    print()
    print("=" * 60)
    print(f"DONE. Processed {len(results)} lesson(s).")
    for r in results:
        rel_les = r["lesson_dir"].relative_to(content_dir.parent) if r["lesson_dir"].is_relative_to(content_dir.parent) else r["lesson_dir"]
        print(f"  • {rel_les}  (lesson={r['statuses']['lesson_html']}, rules={r['statuses']['rules']}, meta={r['statuses']['module_meta']})")
    print()
    print("Next step — validate with:")
    print("  python scripts/ingest_content.py --dry-run")


def main():
    parser = argparse.ArgumentParser(
        description="Prepare input_content/ folder structure idempotently for lessons in input_raw_lessons/.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument(
        "--raw-dir", default=None, metavar="DIR",
        help="Path to raw lessons directory (default: <repo>/input_raw_lessons).",
    )
    parser.add_argument(
        "--files", nargs="*", default=None, metavar="FILE",
        help="One or more HTML source files (lesson and/or homework). If omitted, prepares ALL lessons from --raw-dir.",
    )
    parser.add_argument("--module-index", type=int, default=None, metavar="N",
                        help="Override module order index (preserved from existing module_meta.json if omitted).")
    parser.add_argument("--lesson-index", type=int, default=None, metavar="N",
                        help="Target/override lesson order index (preserved from existing grading_rules.json if omitted).")
    parser.add_argument("--module-slug", default=None, metavar="SLUG",
                        help="Override module slug (preserved from existing module_meta.json if omitted).")
    parser.add_argument("--module-title", default=None, metavar="TITLE",
                        help="Override module title (preserved from existing module_meta.json if omitted).")
    parser.add_argument("--lesson-slug", default=None, metavar="SLUG",
                        help="Override lesson slug (preserved from existing grading_rules.json if omitted).")
    parser.add_argument("--lesson-title", default=None, metavar="TITLE",
                        help="Override lesson title (preserved from existing grading_rules.json if omitted).")
    parser.add_argument("--content-dir", default=None, metavar="DIR",
                        help="Path to input_content/ root (default: <repo>/input_content).")
    parser.add_argument("--overwrite", action="store_true",
                        help="Allow overwriting existing HTML files when source content differs (metadata is still preserved unless explicitly overridden).")
    parser.add_argument("--dry-run", action="store_true",
                        help="Print the plan without writing any files.")
    # Grading policy flags use default=None so re-running preserves existing settings unless explicitly set
    parser.add_argument("--allow-retakes", dest="allow_retakes", action="store_true", default=None,
                        help="Allow student retakes (default for new exercises: False; preserved on re-run).")
    parser.add_argument("--no-allow-retakes", dest="allow_retakes", action="store_false",
                        help="Disallow student retakes.")
    parser.add_argument("--reveal-on-exhausted", dest="reveal_on_exhausted", action="store_true", default=None,
                        help="Show solutions once attempts are exhausted (default for new exercises: True; preserved on re-run).")
    parser.add_argument("--no-reveal-on-exhausted", dest="reveal_on_exhausted", action="store_false",
                        help="Hide solutions after attempts are exhausted.")
    args = parser.parse_args()
    prepare_lesson(args)


if __name__ == "__main__":
    main()

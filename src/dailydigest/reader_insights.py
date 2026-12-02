"""Display evidence and reader utility, without changing recommendation policy."""
from __future__ import annotations

import re
from typing import Any

from .text_matching import term_pattern


def match_evidence(row: Any, topic: str, aliases=()) -> dict[str, str] | None:
    """Quote a literal whole-phrase occurrence; semantic fit alone is not a quote."""
    for term in [topic, *list(aliases)[:3]]:
        if not isinstance(term, str) or not term.strip() or len(term) > 160:
            continue
        pattern = term_pattern(term)
        for text in (getattr(row, 'title', '') or '', getattr(row, 'abstract', '') or ''):
            match = re.search(pattern, text, re.I)
            if match:
                start = max(0, match.start() - 45)
                end = min(len(text), start + 240)
                return {'topic': topic, 'term': text[match.start():match.end()], 'quote': text[start:end]}
    return None


def usefulness_summary(entries: list[dict]) -> dict:
    """A descriptive count, not causal evidence that a ranker improved."""
    grades = [row.get('current_grade') for row in entries]
    rated = [grade for grade in grades if type(grade) is int and grade in {10, 40, 70, 100}]
    useful = sum(grade >= 70 for grade in rated)
    return {'selected': len(grades), 'rated': len(rated), 'useful': useful,
            'unrated': len(grades) - len(rated),
            'basis': 'Current explicit ratings only; unrated picks are unknown. Ratings can change after reading.'}


def digest_label_number(label: str | None) -> int:
    """Numeric edition order, so R2 precedes R10 when choosing a work's representative."""
    digits = ''.join(ch for ch in (label or '') if ch.isdigit())
    return int(digits) if digits else 0


def displayed_grade(value: int, grade: int | None) -> int | None:
    """A legacy neutral records feedback without an explicit usefulness judgment."""
    from .votes import value_to_grade

    # Older HTTP clients sent 0 for neutral and the handler stored a synthetic
    # 40. A reader choosing the actual grade 40 always supplied a negative sign.
    if value == 0 and grade == value_to_grade(0):
        return None
    if grade is not None:
        return grade
    return value_to_grade(value) if value in {-1, 1} else None


def recent_usefulness(limit: int = 14) -> list[dict]:
    """Count visible research works by their representative's current explicit grade."""
    from sqlalchemy import select
    from .dedupe import group_publication_versions
    from .store import (
        DigestItemRow, DigestRow, ItemRow, VoteRow, exclude_publication_companions, init_db, session_scope,
    )

    init_db()
    with session_scope() as session:
        days = select(DigestRow.id).order_by(DigestRow.id.desc()).limit(max(1, min(limit, 30)))
        digests = list(session.scalars(days))
        memberships = (
            select(DigestItemRow.digest_id, DigestItemRow.item_label, ItemRow)
            .join(ItemRow, ItemRow.id == DigestItemRow.item_id)
            .where(DigestItemRow.digest_id.in_(digests), ItemRow.section == 'research')
            .order_by(ItemRow.id)
        )
        rows = session.execute(memberships).all()
        # Older editions used the item's back-pointer. Any authoritative membership,
        # even one from a nonresearch section, takes precedence for the entire day.
        has_recorded_slate = select(DigestItemRow.item_id).where(
            DigestItemRow.digest_id == ItemRow.digest_id
        ).exists()
        legacy = (select(ItemRow.digest_id, ItemRow.item_label, ItemRow)
                  .where(ItemRow.digest_id.in_(digests), ItemRow.section == 'research', ~has_recorded_slate)
                  .order_by(ItemRow.id))
        rows.extend(session.execute(legacy))
        unique_rows = {row.id: row for _, _, row in rows}
        visible = exclude_publication_companions(list(unique_rows.values()), session=session)
        visible_ids = {row.id for row in visible}
        latest_first = (
            select(VoteRow.item_id, VoteRow.value, VoteRow.grade)
            .where(VoteRow.item_id.in_(visible_ids))
            .order_by(VoteRow.created_at.desc(), VoteRow.id.desc())
        )
        ratings = {}
        for item_id, value, grade in session.execute(latest_first):
            ratings.setdefault(item_id, displayed_grade(value, grade))

    by_digest = {day: [] for day in digests}
    for day, _, row in sorted(rows, key=lambda record: digest_label_number(record[1])):
        if row.id in visible_ids:
            by_digest[day].append(row)
    result = []
    for day, candidates in by_digest.items():
        groups = group_publication_versions(candidates, ratings=ratings)
        entries = [{'current_grade': group.primary_rating} for group in groups]
        result.append({'digest_id': day, **usefulness_summary(entries)})
    return result

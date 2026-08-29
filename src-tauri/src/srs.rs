use chrono::{DateTime, Duration, Utc};

/// SM-2 variant adapted to three-way grading (again / hard / good).
/// One schedule per card. Review history is kept in review_log, so the
/// algorithm can be swapped later without losing data.
pub struct SrsState {
    pub ease: f64,
    pub interval_days: f64,
    pub status: String,
    pub due_at: DateTime<Utc>,
    pub learned: bool, // true when the card newly crosses the mature threshold
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Grade {
    /// Failed to recall ("Didn't know").
    Again,
    /// Recalled, but with real effort ("Hardly knew") — holds the schedule.
    Hard,
    /// Recalled ("Knew it") — advances the schedule.
    Good,
}

impl Grade {
    pub fn parse(s: &str) -> Result<Grade, String> {
        match s {
            "again" => Ok(Grade::Again),
            "hard" => Ok(Grade::Hard),
            "good" => Ok(Grade::Good),
            _ => Err(format!("unknown grade: {s}")),
        }
    }

    /// Whether the answer counts as correct (for stats and the review log).
    pub fn correct(self) -> bool {
        !matches!(self, Grade::Again)
    }
}

/// Interval (days) at which a card counts as "learned".
const MATURE_INTERVAL: f64 = 21.0;
const MIN_EASE: f64 = 1.3;
const MAX_EASE: f64 = 2.8;

pub fn apply_grade(ease: f64, interval_days: f64, grade: Grade, now: DateTime<Utc>) -> SrsState {
    match grade {
        Grade::Good => {
            let next_interval = if interval_days < 1.0 {
                1.0
            } else if interval_days < 3.0 {
                3.0
            } else {
                (interval_days * ease).round()
            };
            let ease = (ease + 0.03).min(MAX_EASE);
            let learned = next_interval >= MATURE_INTERVAL;
            SrsState {
                ease,
                interval_days: next_interval,
                status: if learned { "learned" } else { "learning" }.into(),
                due_at: now + Duration::days(next_interval as i64),
                learned,
            }
        }
        Grade::Hard => {
            // Recall succeeded but took effort: hold the schedule where it is —
            // same interval, same ease, due one interval from now. A card still
            // in the sub-day learning step just retries in 10 minutes.
            let due_at = if interval_days < 1.0 {
                now + Duration::minutes(10)
            } else {
                now + Duration::days(interval_days.round() as i64)
            };
            SrsState {
                ease,
                interval_days,
                status: if interval_days >= MATURE_INTERVAL { "learned" } else { "learning" }.into(),
                due_at,
                learned: false,
            }
        }
        Grade::Again => {
            // Failed: the interval path restarts. A card that had already
            // graduated to day-scale intervals comes back tomorrow — a
            // 10-minute retry punishes an occasional slip too hard. New /
            // learning cards keep the quick 10-minute loop.
            let due_at = if interval_days >= 1.0 {
                now + Duration::days(1)
            } else {
                now + Duration::minutes(10)
            };
            SrsState {
                ease: (ease - 0.2).max(MIN_EASE),
                interval_days: 0.0,
                status: "learning".into(),
                due_at,
                learned: false,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progression_new_card() {
        let now = Utc::now();
        let s = apply_grade(2.5, 0.0, Grade::Good, now);
        assert_eq!(s.interval_days, 1.0);
        assert_eq!(s.status, "learning");
        let s = apply_grade(s.ease, s.interval_days, Grade::Good, now);
        assert_eq!(s.interval_days, 3.0);
        let s = apply_grade(s.ease, s.interval_days, Grade::Good, now);
        assert!(s.interval_days > 3.0);
    }

    #[test]
    fn wrong_new_card_retries_in_10_minutes() {
        let now = Utc::now();
        let s = apply_grade(2.5, 0.0, Grade::Again, now);
        assert_eq!(s.interval_days, 0.0);
        assert!(s.ease < 2.5);
        assert_eq!(s.status, "learning");
        assert!(s.due_at <= now + Duration::minutes(11));
    }

    #[test]
    fn wrong_review_card_comes_back_tomorrow() {
        let now = Utc::now();
        let s = apply_grade(2.5, 10.0, Grade::Again, now);
        assert_eq!(s.interval_days, 0.0);
        assert!(s.ease < 2.5);
        assert_eq!(s.status, "learning");
        assert!(s.due_at > now + Duration::hours(23));
        assert!(s.due_at <= now + Duration::days(1));
    }

    #[test]
    fn hard_holds_interval_and_ease() {
        let now = Utc::now();
        let s = apply_grade(2.5, 10.0, Grade::Hard, now);
        assert_eq!(s.interval_days, 10.0);
        assert_eq!(s.ease, 2.5);
        assert_eq!(s.status, "learning");
        assert!(!s.learned);
        assert!(s.due_at > now + Duration::days(9));
        assert!(s.due_at <= now + Duration::days(10));
    }

    #[test]
    fn hard_mature_card_stays_learned() {
        let now = Utc::now();
        let s = apply_grade(2.5, 30.0, Grade::Hard, now);
        assert_eq!(s.interval_days, 30.0);
        assert_eq!(s.status, "learned");
        assert!(!s.learned); // no new crossing — learned_at must not be re-stamped
    }

    #[test]
    fn hard_new_card_retries_in_10_minutes() {
        let now = Utc::now();
        let s = apply_grade(2.5, 0.0, Grade::Hard, now);
        assert_eq!(s.interval_days, 0.0);
        assert!(s.due_at <= now + Duration::minutes(11));
    }

    #[test]
    fn reaches_learned_status() {
        let now = Utc::now();
        let mut ease = 2.5;
        let mut interval = 0.0;
        let mut learned = false;
        for _ in 0..10 {
            let s = apply_grade(ease, interval, Grade::Good, now);
            ease = s.ease;
            interval = s.interval_days;
            if s.learned {
                learned = true;
                assert_eq!(s.status, "learned");
                break;
            }
        }
        assert!(learned, "card should reach learned within 10 correct reviews");
    }

    #[test]
    fn ease_never_below_floor() {
        let now = Utc::now();
        let mut ease = 1.4;
        for _ in 0..5 {
            ease = apply_grade(ease, 5.0, Grade::Again, now).ease;
        }
        assert!(ease >= MIN_EASE);
    }
}

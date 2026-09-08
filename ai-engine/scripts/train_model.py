#!/usr/bin/env python3
# =============================================================================
# Fraud Detection — Model Training Pipeline
# =============================================================================
# Generates a synthetic financial dataset simulating normal transactions and
# rare, high-value fraudulent ones (anomalous IPs, massive amounts, high
# velocity / night-time clustering), then trains an XGBoost classifier and
# an Isolation Forest. Both models are exported as .pkl files into the
# ai-engine/models/ directory for dynamic loading by the worker.
#
# Usage:
#   python scripts/train_model.py                  (from ai-engine/)
#   python ai-engine/scripts/train_model.py         (from project root)
#
# Outputs:
#   models/xgboost_model.joblib   — supervised XGBoost classifier
#   models/isolation_forest.joblib — unsupervised Isolation Forest
# =============================================================================

import os
import sys
import time
import hashlib
from datetime import datetime

import numpy as np
import pandas as pd
import joblib
from sklearn.ensemble import IsolationForest
from sklearn.model_selection import train_test_split
from sklearn.metrics import (
    classification_report,
    roc_auc_score,
    precision_recall_curve,
    average_precision_score,
    confusion_matrix,
)
from xgboost import XGBClassifier


# =============================================================================
# Constants
# =============================================================================

SEED = 42
N_SAMPLES = 50_000
FRAUD_RATE = 0.035  # ~3.5% fraud — realistic for payment systems
TEST_SIZE = 0.2
FEATURE_COLUMNS = [
    "amount",
    "amount_log",
    "hour_of_day",
    "is_high_amount",
    "is_round_amount",
    "is_night",
    "ip_numeric",
]


# =============================================================================
# Synthetic Data Generation
# =============================================================================


def _business_hour_weights() -> np.ndarray:
    """Probability weights favouring business hours (9–18 UTC)."""
    w = np.ones(24, dtype=float)
    w[9:18] = 5.0   # peak business hours
    w[18:22] = 2.0   # early evening — moderate traffic
    w[0:6] = 0.3     # deep night — very low
    return w / w.sum()


def _night_hour_weights() -> np.ndarray:
    """Probability weights favouring night hours — typical fraud pattern."""
    w = np.ones(24, dtype=float)
    w[0:5] = 6.0     # late night / early morning
    w[22:24] = 5.0    # late evening
    w[9:18] = 0.4     # business hours suppressed
    return w / w.sum()


def _generate_ips(n: int, *, cluster_low: float, cluster_high: float) -> np.ndarray:
    """
    Generate normalised IP-numeric values in a given range.
    Mimics the ip_numeric feature produced by fraud_model.extract_features():
      sum(octet * 256^(3-i)) / 256^4  →  value in [0, 1].
    Normal traffic is spread uniformly; fraud clusters in a narrow band.
    """
    return np.random.uniform(cluster_low, cluster_high, size=n)


def generate_synthetic_dataset(
    n_samples: int = N_SAMPLES,
    fraud_rate: float = FRAUD_RATE,
    seed: int = SEED,
) -> pd.DataFrame:
    """
    Build a synthetic financial transaction dataset.

    Normal transactions:
      • Amount: log-normal centred ~$90 (mean=4.5, σ=1.0), capped at $5 000
      • Time:   business-hours weighted
      • IP:     uniformly spread across 0.1–0.9

    Fraudulent transactions (3 attack profiles mixed):
      Profile A — "Massive single charge"
        • Amount $8 000–$50 000, often round ($X,000), late night
      Profile B — "Velocity burst"
        • Amount $500–$4 000 but clustered in night hours, tight IP range
      Profile C — "Moderate anomaly"
        • Amount $2 000–$10 000, mixed hours, very narrow IP cluster

    This diversity forces the model to learn multiple fraud signatures
    rather than just "amount > $X".
    """
    rng = np.random.default_rng(seed)

    n_fraud = int(n_samples * fraud_rate)
    n_normal = n_samples - n_fraud

    # Split fraud into three attack profiles
    n_a = n_fraud // 3
    n_b = n_fraud // 3
    n_c = n_fraud - n_a - n_b

    # ── Normal transactions ───────────────────────────────────────────────
    normal_amount = np.clip(
        rng.lognormal(mean=4.5, sigma=1.0, size=n_normal), 1, 5000
    )
    normal_hour = rng.choice(24, size=n_normal, p=_business_hour_weights())
    normal_ip = _generate_ips(n_normal, cluster_low=0.10, cluster_high=0.90)

    # ── Profile A: massive single charge ──────────────────────────────────
    a_amount = np.clip(rng.lognormal(mean=9.0, sigma=0.8, size=n_a), 8000, 50000)
    # Force ~65% to round thousands
    round_mask_a = rng.random(n_a) < 0.65
    a_amount[round_mask_a] = np.round(a_amount[round_mask_a] / 1000) * 1000
    a_hour = rng.choice(24, size=n_a, p=_night_hour_weights())
    a_ip = _generate_ips(n_a, cluster_low=0.01, cluster_high=0.12)

    # ── Profile B: velocity burst ─────────────────────────────────────────
    b_amount = np.clip(rng.lognormal(mean=6.8, sigma=0.6, size=n_b), 500, 4000)
    b_hour = rng.choice(24, size=n_b, p=_night_hour_weights())
    b_ip = _generate_ips(n_b, cluster_low=0.03, cluster_high=0.08)

    # ── Profile C: moderate anomaly ───────────────────────────────────────
    c_amount = np.clip(rng.lognormal(mean=7.8, sigma=0.7, size=n_c), 2000, 10000)
    c_hour = rng.choice(24, size=n_c, p=_business_hour_weights())  # mixed hours!
    c_ip = _generate_ips(n_c, cluster_low=0.92, cluster_high=0.99)  # high-end cluster

    # ── Assemble DataFrame ────────────────────────────────────────────────
    amounts = np.concatenate([normal_amount, a_amount, b_amount, c_amount])
    hours = np.concatenate([normal_hour, a_hour, b_hour, c_hour]).astype(float)
    ips = np.concatenate([normal_ip, a_ip, b_ip, c_ip])
    labels = np.concatenate([
        np.zeros(n_normal, dtype=int),
        np.ones(n_a + n_b + n_c, dtype=int),
    ])

    df = pd.DataFrame({
        "amount": amounts,
        "hour_of_day": hours,
        "ip_numeric": ips,
        "label": labels,
    })

    # Derived features (must match fraud_model.extract_features exactly)
    df["amount_log"] = np.log1p(df["amount"])
    df["is_high_amount"] = (df["amount"] > 5000).astype(float)
    df["is_round_amount"] = (
        (df["amount"] % 100 == 0) & (df["amount"] > 0)
    ).astype(float)
    df["is_night"] = (
        (df["hour_of_day"] < 6) | (df["hour_of_day"] > 22)
    ).astype(float)

    # Shuffle
    df = df.sample(frac=1, random_state=seed).reset_index(drop=True)

    return df


# =============================================================================
# Training Pipeline
# =============================================================================


def train_pipeline(output_dir: str) -> None:
    """End-to-end training: data → models → evaluation → export."""

    header = "AI Fraud Detection — Model Training Pipeline"
    print(f"\n{'=' * 70}")
    print(f"  {header}")
    print(f"{'=' * 70}")
    print(f"  Started : {datetime.now().isoformat()}")
    print(f"  Output  : {os.path.abspath(output_dir)}")
    print(f"  Samples : {N_SAMPLES:,}  |  Fraud rate : {FRAUD_RATE * 100:.1f}%")
    print()

    # ── 1. Generate Data ──────────────────────────────────────────────────
    print("📊 Generating synthetic financial dataset...")
    t0 = time.perf_counter()
    df = generate_synthetic_dataset()
    gen_time = time.perf_counter() - t0

    X = df[FEATURE_COLUMNS].values
    y = df["label"].values

    n_normal = (y == 0).sum()
    n_fraud = (y == 1).sum()
    print(f"   Total samples : {len(df):>7,}")
    print(f"   Normal        : {n_normal:>7,}  ({n_normal / len(df) * 100:.1f}%)")
    print(f"   Fraudulent    : {n_fraud:>7,}  ({n_fraud / len(df) * 100:.1f}%)")
    print(f"   Generated in  : {gen_time:.2f}s")

    # ── 2. Train/Test Split ───────────────────────────────────────────────
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=TEST_SIZE, random_state=SEED, stratify=y,
    )
    print(f"\n   Train set     : {len(X_train):>7,} samples")
    print(f"   Test set      : {len(X_test):>7,} samples")

    # ── 3. Train Isolation Forest (unsupervised) ──────────────────────────
    print("\n🌲 Training Isolation Forest (unsupervised anomaly detector)...")
    t0 = time.perf_counter()
    iso_forest = IsolationForest(
        n_estimators=300,
        contamination=FRAUD_RATE,
        max_samples="auto",
        random_state=SEED,
        n_jobs=-1,
    )
    iso_forest.fit(X_train)
    if_time = time.perf_counter() - t0
    print(f"   ✅ Isolation Forest trained in {if_time:.2f}s")

    # ── 4. Train XGBoost (supervised) ─────────────────────────────────────
    print("\n🚀 Training XGBoost Classifier (supervised)...")

    n_neg = (y_train == 0).sum()
    n_pos = (y_train == 1).sum()
    scale_pos_weight = n_neg / n_pos if n_pos > 0 else 1.0

    xgb_model = XGBClassifier(
        n_estimators=300,
        max_depth=6,
        learning_rate=0.08,
        subsample=0.8,
        colsample_bytree=0.8,
        min_child_weight=3,
        gamma=0.1,
        reg_alpha=0.1,
        reg_lambda=1.0,
        scale_pos_weight=scale_pos_weight,
        eval_metric="logloss",
        random_state=SEED,
        n_jobs=-1,
    )

    t0 = time.perf_counter()
    xgb_model.fit(
        X_train, y_train,
        eval_set=[(X_test, y_test)],
        verbose=False,
    )
    xgb_time = time.perf_counter() - t0
    print(f"   ✅ XGBoost trained in {xgb_time:.2f}s")

    # ── 5. Holdout Validation ─────────────────────────────────────────────
    print("\n🔄 Running train/validation holdout evaluation...")
    X_tr, X_val, y_tr, y_val = train_test_split(
        X_train, y_train, test_size=0.2, random_state=SEED + 1, stratify=y_train,
    )
    val_model = XGBClassifier(**xgb_model.get_params())
    val_model.fit(X_tr, y_tr, eval_set=[(X_val, y_val)], verbose=False)
    val_proba = val_model.predict_proba(X_val)[:, 1]
    val_auc = roc_auc_score(y_val, val_proba)
    print(f"   Validation ROC-AUC : {val_auc:.4f}")

    # ── 6. Evaluation ─────────────────────────────────────────────────────
    print(f"\n{'─' * 70}")
    print("📈 Test Set Evaluation")
    print(f"{'─' * 70}")

    y_pred = xgb_model.predict(X_test)
    y_proba = xgb_model.predict_proba(X_test)[:, 1]

    # Classification report
    print("\nXGBoost Classification Report:")
    print(classification_report(y_test, y_pred, target_names=["Normal", "Fraud"]))

    # ROC-AUC
    roc_auc = roc_auc_score(y_test, y_proba)
    print(f"   ROC-AUC Score       : {roc_auc:.4f}")

    # Average Precision (PR-AUC) — better metric for imbalanced data
    ap = average_precision_score(y_test, y_proba)
    print(f"   Avg Precision (AP)  : {ap:.4f}")

    # Confusion matrix
    cm = confusion_matrix(y_test, y_pred)
    tn, fp, fn, tp = cm.ravel()
    print(f"\n   Confusion Matrix:")
    print(f"   ┌──────────┬──────────┬──────────┐")
    print(f"   │          │ Pred Neg │ Pred Pos │")
    print(f"   ├──────────┼──────────┼──────────┤")
    print(f"   │ True Neg │ {tn:>8,} │ {fp:>8,} │")
    print(f"   │ True Pos │ {fn:>8,} │ {tp:>8,} │")
    print(f"   └──────────┴──────────┴──────────┘")

    # Optimal threshold via precision-recall curve
    precisions, recalls, thresholds = precision_recall_curve(y_test, y_proba)
    f1_scores = 2 * (precisions * recalls) / (precisions + recalls + 1e-8)
    best_idx = np.argmax(f1_scores)
    best_threshold = thresholds[best_idx] if best_idx < len(thresholds) else 0.5
    print(f"\n   Optimal F1 threshold : {best_threshold:.4f}")
    print(f"   Best F1 score        : {f1_scores[best_idx]:.4f}")

    # Feature importance
    print(f"\n{'─' * 70}")
    print("🔍 Feature Importance")
    print(f"{'─' * 70}")
    importances = xgb_model.feature_importances_
    sorted_features = sorted(
        zip(FEATURE_COLUMNS, importances), key=lambda x: -x[1]
    )
    for name, imp in sorted_features:
        bar = "█" * int(imp * 40)
        print(f"   {name:20s}  {imp:.4f}  {bar}")

    # ── 7. Export Models ──────────────────────────────────────────────────
    print(f"\n{'─' * 70}")
    print("💾 Exporting Models")
    print(f"{'─' * 70}")

    os.makedirs(output_dir, exist_ok=True)

    if_path = os.path.join(output_dir, "isolation_forest.joblib")
    xgb_path = os.path.join(output_dir, "xgboost_model.joblib")

    joblib.dump(iso_forest, if_path)
    joblib.dump(xgb_model, xgb_path)

    if_size = os.path.getsize(if_path)
    xgb_size = os.path.getsize(xgb_path)

    # Compute checksums for reproducibility verification
    if_hash = _file_md5(if_path)
    xgb_hash = _file_md5(xgb_path)

    print(f"   Isolation Forest : {if_path}")
    print(f"                      {if_size / 1024:.1f} KB  |  MD5: {if_hash[:12]}...")
    print(f"   XGBoost          : {xgb_path}")
    print(f"                      {xgb_size / 1024:.1f} KB  |  MD5: {xgb_hash[:12]}...")

    # ── Summary ───────────────────────────────────────────────────────────
    total_time = gen_time + if_time + xgb_time
    print(f"\n{'=' * 70}")
    print(f"  ✅ Training complete!")
    print(f"  Finished : {datetime.now().isoformat()}")
    print(f"  Duration : {total_time:.2f}s")
    print(f"  ROC-AUC  : {roc_auc:.4f}  |  AP : {ap:.4f}")
    print(f"{'=' * 70}\n")


def _file_md5(path: str) -> str:
    """Compute MD5 hash of a file for reproducibility checks."""
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            h.update(chunk)
    return h.hexdigest()


# =============================================================================
# Entry Point
# =============================================================================

if __name__ == "__main__":
    # Resolve the models/ directory relative to this script
    script_dir = os.path.dirname(os.path.abspath(__file__))
    models_dir = os.path.join(script_dir, "..", "models")
    models_dir = os.path.normpath(models_dir)

    train_pipeline(output_dir=models_dir)

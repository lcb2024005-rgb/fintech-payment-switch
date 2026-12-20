# =============================================================================
# Model Training Script
# =============================================================================
# Generates synthetic transaction data and trains:
# 1. Isolation Forest (unsupervised anomaly detection)
# 2. XGBoost Classifier (supervised fraud classification)
#
# Usage: python -m src.model.train
# =============================================================================

import os
import sys
from datetime import datetime

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import IsolationForest
from sklearn.metrics import classification_report, roc_auc_score
from sklearn.model_selection import train_test_split
from xgboost import XGBClassifier

# Add parent directory to path for standalone execution
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))


def generate_synthetic_data(n_samples: int = 10000, fraud_rate: float = 0.03) -> pd.DataFrame:
    """
    Generate synthetic transaction data with realistic fraud patterns.

    Normal transactions:
    - Amount: $1 - $2000, normal distribution
    - Hours: Business hours weighted
    - Round amounts: ~10% chance

    Fraudulent transactions:
    - Amount: $3000 - $50000, skewed high
    - Hours: Night-time weighted (0-5, 22-23)
    - Round amounts: ~60% chance
    - Clustered IPs
    """
    np.random.seed(42)

    n_fraud = int(n_samples * fraud_rate)
    n_normal = n_samples - n_fraud

    # ── Normal Transactions ───────────────────────────────────────────────
    normal_data = {
        "amount": np.clip(np.random.lognormal(mean=4.5, sigma=1.0, size=n_normal), 1, 5000),
        "amount_log": None,  # Computed later
        "hour_of_day": np.random.choice(range(24), size=n_normal, p=_business_hour_probs()),
        "is_high_amount": None,
        "is_round_amount": None,
        "is_night": None,
        "ip_numeric": np.random.uniform(0.1, 0.9, size=n_normal),
        "label": np.zeros(n_normal, dtype=int),
    }

    # ── Fraudulent Transactions ───────────────────────────────────────────
    fraud_data = {
        "amount": np.clip(np.random.lognormal(mean=8.0, sigma=1.5, size=n_fraud), 3000, 50000),
        "amount_log": None,
        "hour_of_day": np.random.choice(range(24), size=n_fraud, p=_night_hour_probs()),
        "is_high_amount": None,
        "is_round_amount": None,
        "is_night": None,
        "ip_numeric": np.random.uniform(0.01, 0.15, size=n_fraud),  # Clustered IPs
        "label": np.ones(n_fraud, dtype=int),
    }

    # Combine
    df = pd.DataFrame({
        "amount": np.concatenate([normal_data["amount"], fraud_data["amount"]]),
        "hour_of_day": np.concatenate([normal_data["hour_of_day"], fraud_data["hour_of_day"]]).astype(float),
        "ip_numeric": np.concatenate([normal_data["ip_numeric"], fraud_data["ip_numeric"]]),
        "label": np.concatenate([normal_data["label"], fraud_data["label"]]),
    })

    # Match the currency precision and the features computed at serving time.
    # Make some fraud examples round by changing the amount itself. The
    # feature extractor never sees the label when processing a real request.
    df["amount"] = df["amount"].round(2)
    round_mask = (df["label"] == 1) & (np.random.random(len(df)) < 0.6)
    df.loc[round_mask, "amount"] = df.loc[round_mask, "amount"].round(-2)

    # Derived features
    df["amount_log"] = np.log1p(df["amount"])
    df["is_high_amount"] = (df["amount"] > 5000).astype(float)
    df["is_round_amount"] = ((df["amount"] % 100 == 0) & (df["amount"] > 0)).astype(float)

    df["is_night"] = ((df["hour_of_day"] < 6) | (df["hour_of_day"] > 22)).astype(float)

    # Shuffle
    df = df.sample(frac=1, random_state=42).reset_index(drop=True)

    return df


def _business_hour_probs():
    """Probability distribution favoring business hours (9-18)."""
    probs = np.ones(24)
    probs[9:18] = 5.0  # Business hours get 5x weight
    probs[0:6] = 0.3   # Night gets low weight
    return probs / probs.sum()


def _night_hour_probs():
    """Probability distribution favoring night hours (fraud patterns)."""
    probs = np.ones(24)
    probs[0:5] = 5.0   # Late night / early morning
    probs[22:24] = 4.0  # Late evening
    probs[9:18] = 0.5   # Business hours get low weight
    return probs / probs.sum()


def train_models(output_dir: str = "./models"):
    """Train and save both models."""
    print("=" * 70)
    print("  AI Fraud Detection — Model Training Pipeline")
    print("=" * 70)
    print(f"\n  Started: {datetime.now().isoformat()}")
    print(f"  Output:  {os.path.abspath(output_dir)}\n")

    # ── Generate Data ─────────────────────────────────────────────────────
    print("📊 Generating synthetic transaction data...")
    df = generate_synthetic_data(n_samples=10000, fraud_rate=0.03)

    feature_cols = ["amount", "amount_log", "hour_of_day", "is_high_amount",
                    "is_round_amount", "is_night", "ip_numeric"]

    X = df[feature_cols].values
    y = df["label"].values

    print(f"   Total samples:  {len(df)}")
    print(f"   Normal:         {(y == 0).sum()} ({(y == 0).mean() * 100:.1f}%)")
    print(f"   Fraudulent:     {(y == 1).sum()} ({(y == 1).mean() * 100:.1f}%)")

    # ── Train/Test Split ──────────────────────────────────────────────────
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42, stratify=y
    )

    print(f"\n   Train set:      {len(X_train)} samples")
    print(f"   Test set:       {len(X_test)} samples")

    # ── Train Isolation Forest ────────────────────────────────────────────
    print("\n🌲 Training Isolation Forest (unsupervised)...")
    iso_forest = IsolationForest(
        n_estimators=200,
        contamination=0.03,
        random_state=42,
        n_jobs=-1,
    )
    iso_forest.fit(X_train)
    print("   ✅ Isolation Forest trained")

    # ── Train XGBoost ─────────────────────────────────────────────────────
    print("\n🚀 Training XGBoost Classifier (supervised)...")

    # Handle class imbalance with scale_pos_weight
    n_neg = (y_train == 0).sum()
    n_pos = (y_train == 1).sum()
    scale_pos_weight = n_neg / n_pos if n_pos > 0 else 1.0

    xgb_model = XGBClassifier(
        n_estimators=200,
        max_depth=6,
        learning_rate=0.1,
        scale_pos_weight=scale_pos_weight,
        eval_metric="logloss",
        random_state=42,
        n_jobs=-1,
    )
    xgb_model.fit(X_train, y_train)
    print("   ✅ XGBoost trained")

    # ── Evaluate ──────────────────────────────────────────────────────────
    print("\n📈 Evaluation Results:")
    print("-" * 50)

    y_pred = xgb_model.predict(X_test)
    y_pred_proba = xgb_model.predict_proba(X_test)[:, 1]

    print("\nXGBoost Classification Report:")
    print(classification_report(y_test, y_pred, target_names=["Normal", "Fraud"]))

    roc_auc = roc_auc_score(y_test, y_pred_proba)
    print(f"ROC-AUC Score: {roc_auc:.4f}")

    # Feature importance
    print("\nFeature Importance:")
    importances = xgb_model.feature_importances_
    for name, imp in sorted(zip(feature_cols, importances, strict=True), key=lambda x: -x[1]):
        bar = "█" * int(imp * 50)
        print(f"   {name:20s} {imp:.4f} {bar}")

    # ── Save Models ───────────────────────────────────────────────────────
    os.makedirs(output_dir, exist_ok=True)

    if_path = os.path.join(output_dir, "isolation_forest.joblib")
    xgb_path = os.path.join(output_dir, "xgboost_model.joblib")

    joblib.dump(iso_forest, if_path)
    joblib.dump(xgb_model, xgb_path)

    print("\n💾 Models saved:")
    print(f"   Isolation Forest: {if_path} ({os.path.getsize(if_path) / 1024:.1f} KB)")
    print(f"   XGBoost:          {xgb_path} ({os.path.getsize(xgb_path) / 1024:.1f} KB)")
    print(f"\n✅ Training complete! ({datetime.now().isoformat()})")
    print("=" * 70)


if __name__ == "__main__":
    # Determine output directory
    script_dir = os.path.dirname(os.path.abspath(__file__))
    models_dir = os.path.join(script_dir, "..", "..", "models")
    train_models(output_dir=models_dir)

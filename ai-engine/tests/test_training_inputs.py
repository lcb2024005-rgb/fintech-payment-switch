"""Training amounts and derived features must represent the same USD transaction."""
import numpy as np

from src.model.train import generate_synthetic_data


def test_training_matches_serving_money_features():
    sample = generate_synthetic_data()
    amount = sample["amount"].to_numpy()
    cents = np.rint(100 * amount)
    assert np.allclose(100 * amount, cents, rtol=0, atol=1e-7)
    assert np.array_equal(sample["is_round_amount"], (amount > 0) & (amount % 100 == 0))
    assert np.allclose(sample["amount_log"], np.log1p(amount))
    assert np.array_equal(sample["is_high_amount"], amount > 5000)

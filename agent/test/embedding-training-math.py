"""对照随包固定版本的标准损失，验证公式和梯度，而非只复述实现。"""
import importlib.util
import pathlib
import torch
from sentence_transformers.losses import ContrastiveLoss

torch.set_num_threads(2)
spec = importlib.util.spec_from_file_location('actual', pathlib.Path(__file__).parents[1] / 'lib/embedding-train-loss.py')
actual = importlib.util.module_from_spec(spec)
spec.loader.exec_module(actual)


class Identity(torch.nn.Module):
    def forward(self, features):
        return {'sentence_embedding': features['embedding']}


torch.manual_seed(42)
for margin in [0, .25, .5, .75, 1, 1.5]:
    for labels in [torch.zeros(8), torch.ones(8), torch.tensor([0., 1.] * 4)]:
        q = torch.randn(8, 12, requires_grad=True)
        d = torch.randn(8, 12, requires_grad=True)
        reference = ContrastiveLoss(Identity(), margin=margin)([{'embedding': q}, {'embedding': d}], labels)
        observed = actual.contrastive_pair_loss(q, d, labels, margin).mean()
        torch.testing.assert_close(observed, reference)
        ref_grads = torch.autograd.grad(reference, (q, d), retain_graph=True)
        grads = torch.autograd.grad(observed, (q, d))
        for a, b in zip(grads, ref_grads):
            torch.testing.assert_close(a, b)
print('Standard ContrastiveLoss values and gradients match for six margins and mixed, all-positive and all-negative batches')

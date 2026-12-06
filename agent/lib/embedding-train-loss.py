"""与 Sentence Transformers 5.1.2 ContrastiveLoss 的逐条损失一致。

整个候选批次均参与；0/1 是二元反馈，不从其他问题制造批内负例。
"""
import torch
import torch.nn.functional as F


def contrastive_pair_loss(queries, descriptions, labels, margin):
    distances = 1 - F.cosine_similarity(queries, descriptions)
    return 0.5 * (labels.float() * distances.square()
                  + (1 - labels).float() * F.relu(margin - distances).square())
